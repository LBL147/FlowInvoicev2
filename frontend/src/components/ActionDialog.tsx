import { useEffect, useRef, useState } from "react";
import { Alert, Button, Input, Spin } from "antd";
import { ApiError, decide, getRequest, pay } from "../api/client";
import type { RequestDetail, RequestSummary } from "../api/types";
import { useRole } from "../context/RoleContext";
import { RequestModal } from "./RequestTable";

interface ActionProps {
  id: string;
  queue: RequestSummary[];
  finance?: boolean;
  reload: () => void;
  close: () => void;
}

/** 审批与出纳共用。只继续处理当前打开的单，队列发生变化时重新鉴权。 */
export function ActionDialog({ id, queue, finance, reload, close }: ActionProps) {
  const { can } = useRole();
  const [current, setCurrent] = useState<RequestDetail>();
  const [comment, setComment] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [retry, setRetry] = useState(0);
  const busy = useRef(false);
  const row = queue.find((r) => r.request_id === id);
  const signature = row && [row.status, row.current_step, row.allowed_actions?.join()].join("/");
  const previous = useRef(signature);

  useEffect(() => {
    // 业务：空意见被拒后原位补填，办结时将焦点交给仍然可用的关闭操作。
    if (error && !refreshing) document.getElementById("comment")?.focus();
  }, [error, refreshing]);

  useEffect(() => {
    // 作用：切换工单或关闭后忽略迟到的 GET，写入途中以该次响应为准。
    let active = true;
    if (busy.current) return;
    const changed = previous.current !== signature;
    previous.current = signature;
    if (changed) setRefreshing(true);
    getRequest(id).then((detail) => {
      if (!active) return;
      setCurrent(detail);
      setRefreshing(false);
      if (changed) setNotice((old) => old || "待办或权限已变化，已更新详情");
    }).catch((e) => {
      if (active) {
        setCurrent(undefined);
        setRefreshing(false);
        setError(e.message);
      }
    });
    return () => { active = false; };
  }, [id, signature, retry]);

  if (!current) return error ? <Alert type="error" showIcon message={error} onClose={close} closable
    action={<Button onClick={() => { setError(""); setRetry(retry + 1); }}>重试</Button>} /> : <Spin fullscreen tip="正在读取单据" />;

  // 业务：页面权限和当前单据动作取交集。即使同一账号有多个角色，也不能跨步骤执行。
  const allowed = current.allowed_actions ?? [];
  const review = current.current_step === "review";
  const actionable = finance
    ? current.status === "approved" && can("payment.confirm") && allowed.includes("pay")
    : current.status === "in_review" && allowed.includes("approve")
      && (review ? can("review.decide") : current.current_step === "leader_decision" && can("leader.decide"));
  const required = current.compliance_checks?.some((c) => !c.passed);

  async function act(action: "approve" | "return" | "void" | "pay") {
    if (!actionable || busy.current || refreshing) return;
    if ((action === "return" || action === "void") && !comment.trim()) {
      setError(action === "return" ? "请填写退回原因" : "请填写作废原因");
      return;
    }
    // 作用：同步锁覆盖 React 重绘前的连点，审批与否决互斥。
    busy.current = true;
    setPending(action);
    setError("");
    try {
      const result = action === "pay" ? await pay(id, { comment }) : await decide(id, { action, comment });
      setCurrent(result);
      setComment("");
      setNotice(result.current_step === "leader_decision" ? "复核通过，已转总经理终审"
        : action === "pay" ? "已记录模拟付款并通知报销人" : action === "approve" ? "已批准，待模拟付款"
          : action === "return" ? "已退回" : "已作废");
      reload();
    } catch (e) {
      setError((e as Error).message);
      // 业务：批注错误原位修正。权限变化、冲突或网络中断时先重读，禁止盲目重放写入。
      if (!(e instanceof ApiError && e.status === 400)) {
        setRefreshing(true);
        setRetry((n) => n + 1);
        reload();
      }
    } finally {
      busy.current = false;
      setPending("");
    }
  }
  return <RequestModal detail={current} returnToRefresh={!!notice && !actionable} onClose={() => { if (!busy.current) close(); }}>
    <div className="decision">
      {error && <div role="alert" id="decision-error" className="decision-error">{error}</div>}
      {!actionable ? <div className="ticket-title">
        <span role="status">{notice || "单据已处理或当前无操作权限，仅可查看"}</span>
        <Button autoFocus onClick={close}>关闭详情</Button>
      </div> : refreshing ? <span role="status">正在核对最新状态…</span> : <>
        <label htmlFor="comment">{finance ? "模拟付款备注（可选），确认后仅记录模拟付款"
          : "审批意见 · " + (required ? "批准须填写特批理由" : "批准可不填") + "，" + (review ? "退回" : "作废") + "须说明原因"}</label>
        <Input.TextArea id="comment" rows={2} value={comment} disabled={!!pending}
          aria-describedby={error ? "decision-error" : undefined}
          onChange={(e) => { setComment(e.target.value); setError(""); }}
          placeholder={finance ? "填写模拟付款备注" : "填写审批意见或退回、作废原因"} />
        <div className="form-actions" aria-busy={!!pending}>
          {pending && <span role="status" className="muted">{finance ? "正在记录付款…" : "正在提交…"}</span>}
          {finance ? <Button type="primary" loading={!!pending} onClick={() => act("pay")}>确认模拟打款</Button> : <>
            {review && allowed.includes("return") && <Button danger disabled={!!pending} loading={pending === "return"} onClick={() => act("return")}>退回</Button>}
            {!review && allowed.includes("void") && <Button danger disabled={!!pending} loading={pending === "void"} onClick={() => act("void")}>作废</Button>}
            <Button type="primary" disabled={!!pending} loading={pending === "approve"} onClick={() => act("approve")}>批准</Button>
          </>}
        </div>
      </>}
    </div>
  </RequestModal>;
}
