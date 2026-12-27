// 审批中心（审核端）—— 按角色显示待办，查看详情 + 批准/退回/作废
// 业务：按钮按 角色×步骤 渲染，与后端 _authorize 权限一致；越权按钮不出现
import { useCallback, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input } from "antd";
import { decide, getRequest, listRequests } from "../api/client";
import type { RequestDetail } from "../api/types";
import { RefreshButton, RequestModal, RequestTable } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

export function ReviewPage() {
  const { user, can } = useRole();
  const { message } = AntApp.useApp();
  const [current, setCurrent] = useState<RequestDetail | null>(null);
  const [comment, setComment] = useState("");
  const [acting, setActing] = useState(false);

  // 业务：审批队列只请求当前步骤指派给本人的待办。
  const load = useCallback(() => listRequests(undefined, { approver_id: user.employee_id }), [user.employee_id]);
  const { data, error, loading, reload } = useRecords(load, true);

  const openDetail = async (id: string) => {
    try {
      setCurrent(await getRequest(id));
      setComment("");
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  const act = async (action: string) => {
    if (!current) return;
    setActing(true);
    try {
      await decide(current.request_id, { action, comment });
      message.success(action === "approve" ? "已批准" : action === "return" ? "已退回" : "已作废");
      setCurrent(null);
      reload();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActing(false);
    }
  };

  // 业务：同一账号可能有多种权限，操作还须匹配当前步骤与实际指派。
  const chain = current?.approval_chain ?? [];
  const canReview = current?.current_step === "review" && can("review.decide") && chain[0]?.id === user.employee_id;
  const canLead = current?.current_step === "leader_decision" && can("leader.decide")
    && chain[chain.length - 1]?.id === user.employee_id;

  return (
    <div className="page-stack">
      <Card className="table-card" title="待我审批" extra={<RefreshButton onRefresh={reload} />}>
        {error ? <Alert showIcon type="error" message={error} /> : (
          <RequestTable items={data ?? []} loading={loading} emptyText="暂无待办"
            showEmployee action="查看并处理" onView={openDetail} />
        )}
      </Card>
      <RequestModal detail={current} onClose={() => setCurrent(null)}>
        {(canReview || canLead) && (
          <div className="decision">
            <label htmlFor="comment">审批意见（合规检查未通过时，批准须填写理由）</label>
            <Input.TextArea id="comment" rows={2} value={comment} onChange={(e) => setComment(e.target.value)}
              placeholder="填写审批意见或退回、作废原因" />
            <div className="form-actions">
              {canReview && <Button danger loading={acting} onClick={() => act("return")}>退回</Button>}
              {canLead && <Button danger loading={acting} onClick={() => act("void")}>作废</Button>}
              <Button type="primary" loading={acting} onClick={() => act("approve")}>批准</Button>
            </div>
          </div>
        )}
      </RequestModal>
    </div>
  );
}
