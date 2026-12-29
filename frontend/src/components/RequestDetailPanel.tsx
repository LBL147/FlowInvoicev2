import { forwardRef, useImperativeHandle, useRef } from "react";
import { AssistantDrawer } from "./AssistantDrawer";
import { Alert, Card, Collapse, Descriptions, List, Timeline } from "antd";
import type { RequestDetail } from "../api/types";
import { Money, remainingAmount } from "./Money";
import { RiskEvidencePanel, type EvidenceHandle } from "./RiskEvidencePanel";
import { StatusTag } from "./StatusTag";

/** 业务：当前人取实际挂起点对应的指派快照，付款前没有具体出纳姓名。 */
function nextHandler(detail: RequestDetail) {
  if (detail.status === "approved") return "财务出纳 · 待模拟付款";
  if (detail.status === "paid") return "已记录模拟付款";
  if (detail.status === "returned") return "报销人 · 待补正";
  if (detail.status === "voided") return "流程终止";
  const chain = detail.approval_chain ?? [];
  const node = detail.current_step === "review" ? chain[0]
    : detail.current_step === "leader_decision" ? chain[chain.length - 1] : null;
  return node ? [node.name || node.id, node.role].join(" · ") : "暂无指派";
}

/** 弹窗将本栏放在滚动区之外，提交结果复用相同金额口径。 */
export function RequestHeader({ detail }: { detail: RequestDetail }) {
  const total = detail.total_amount ?? detail.invoice_data?.amount ?? (detail.rejected?.length ? 0 : null);
  return <div className="detail-heading">
    <strong>{detail.request_id}</strong>
    <StatusTag status={detail.status} />
    <span>有效金额 <Money value={total} /></span>
    <span>{["in_review", "approved", "returned"].includes(detail.status) && "下一处理人 · "}{nextHandler(detail)}</span>
  </div>;
}

const decisions: Record<string, string> = { approve: "批准", return: "退回", void: "作废", pay: "模拟付款" };

/** 计划与实绩分开。早退不补审批节点，payment 和同一次 pay 留痕只显示一次。 */
function ApprovalTimeline({ detail }: { detail: RequestDetail }) {
  const chain = detail.approval_chain ?? [];
  const records = (detail.approval_records ?? []).filter((r) => !detail.payment || r.decision !== "pay");
  if (detail.payment) records.push({ ...detail.payment, decision: "pay", role: "财务出纳" });
  const items = records.map((r) => {
    const actor = chain.find((node) => node.id === r.actor);
    return {
      color: ["approve", "pay"].includes(r.decision) ? "green" : "red",
      children: <div data-decision={r.decision}>
        <b>{r.role} · {decisions[r.decision] ?? r.decision}</b>　{actor?.name} {r.actor}　<span className="muted">{r.time}</span>
        {r.comment && <div>{r.comment}</div>}
      </div>,
    };
  });
  if (detail.status === "in_review" || detail.status === "approved") {
    items.push({ color: "blue", children: <b>等待 {nextHandler(detail)}</b> });
  } else if (!items.length) {
    items.push({ color: "gray", children: <span>{detail.status === "returned" ? "入审前退回" : "无审批留痕"}</span> });
  }
  return <Card size="small" title="审批进度" className="approval-timeline">
    {chain.length > 0 && <p>审批链　{chain.map((node) => node.role + "（" + (node.name || node.id) + "）").join(" → ")}</p>}
    <Timeline items={items} />
  </Card>;
}

export const RequestDetailPanel = forwardRef<EvidenceHandle, { detail: RequestDetail; inModal?: boolean }>(
function RequestDetailPanel({ detail, inModal }, ref) {
  const root = useRef<HTMLDivElement>(null);
  const evidence = useRef<EvidenceHandle>(null);
  function locate(reference: string) {
    if (reference !== "timeline" && reference !== "review") return evidence.current?.locate(reference) ?? false;
    const node = root.current?.querySelector<HTMLElement>(reference === "timeline" ? ".approval-timeline" : ".risk-evidence");
    if (!node) return false;
    node.tabIndex = -1;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "start" });
    return true;
  }
  useImperativeHandle(ref, () => ({ locate }));
  const advance = detail.advance_application;
  const checks = (detail.compliance_checks ?? []).filter((c) => !detail.risk_report || !c.rule_id);
  return (
    <div className="request-detail" ref={root}>
      {!inModal && <RequestHeader detail={detail} />}
      <AssistantDrawer key={[detail.request_id, detail.status, detail.current_step].join("/")}
        id={detail.request_id} total={detail.total_amount} locate={locate} />
      {detail.return_reason && <Alert showIcon type={detail.status === "returned" ? "warning" : "error"}
        message={detail.return_reason.message}
        description={detail.return_reason.suggestion && "建议：" + detail.return_reason.suggestion} />}
      <RiskEvidencePanel ref={evidence} key={detail.request_id} detail={detail} />
      <ApprovalTimeline detail={detail} />

      {detail.summary && <Card size="small" title="审核总结">
        <div style={{ whiteSpace: "pre-wrap" }}>{detail.summary}</div>
      </Card>}

      {/* 合规检查 */}
      {checks.length > 0 && (
        <Card size="small" title="合规检查">
          <List
            size="small"
            dataSource={checks}
            renderItem={(c) => (
              <List.Item>
                {/* 业务：原有合规检查未通过时，批准必须批注，区别于逐票拒收和金额提示。 */}
                <StatusTag status={c.passed ? "passed" : "comment_required"} />
                <span>{c.item}：{c.detail}</span>
              </List.Item>
            )}
          />
        </Card>
      )}

      {/* 事前申请快照 */}
      <Descriptions column={1} size="small" bordered>
        <Descriptions.Item label="事前申请">
          {advance ? (
            <div>
              {advance.app_id}（{advance.start_date} 至 {advance.end_date}，{advance.purpose}）
              <div className="budget">
                <div>申请预算<Money value={advance.estimated_amount} /></div>
                {advance.reserved_amount != null && (
                  <>
                    <div>提交前占用<Money value={advance.reserved_amount} /></div>
                    <div>提交前余额<Money value={remainingAmount(advance)} balance /></div>
                  </>
                )}
              </div>
            </div>
          ) : (
            "无"
          )}
        </Descriptions.Item>
      </Descriptions>

      {/* 留痕（通知 + 邮件） */}
      {(detail.messages.length > 0 || detail.emails.length > 0) && (
        <Collapse
          size="small"
          items={[
            {
              key: "trace",
              label: `通知 / 邮件留痕（${detail.messages.length + detail.emails.length}）`,
              children: (
                <List
                  size="small"
                  dataSource={[
                    ...detail.messages.map((m) => `[通知] ${m.to_role} | ${m.content}`),
                    ...detail.emails.map((e) => `[邮件] → ${e.to_address} | ${e.subject}`),
                  ]}
                  renderItem={(item) => (
                    <List.Item>
                      <div style={{ whiteSpace: "pre-wrap" }}>{item}</div>
                    </List.Item>
                  )}
                />
              ),
            },
          ]}
        />
      )}
    </div>
  );
});
