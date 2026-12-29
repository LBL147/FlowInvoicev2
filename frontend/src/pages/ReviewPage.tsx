// 审批中心（审核端）—— 按角色显示待办，查看详情 + 批准/退回/作废
// 业务：按钮按服务端返回的本单动作渲染；越权按钮不出现
import { useCallback, useState } from "react";
import { Card } from "antd";
import { listRequests } from "../api/client";
import { ActionDialog } from "../components/ActionDialog";
import { RefreshButton, RequestTable, Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

export function ReviewPage() {
  const { user } = useRole();
  const [id, setId] = useState("");

  // 业务：审批队列只请求当前步骤指派给本人的待办。
  const load = useCallback(() => listRequests(undefined, { approver_id: user.employee_id }), [user.employee_id]);
  const { data, error, loading, reload } = useRecords(load, true);

  return (
    <div className="page-stack">
      <Card className="table-card" title="待我审批" extra={<RefreshButton onRefresh={reload} />}>
        {error ? <Retry error={error} reload={reload} /> : (
          <RequestTable items={data ?? []} loading={loading} emptyText="暂无待办"
            showEmployee action="查看并处理" onView={setId} />
        )}
      </Card>
      {id && <ActionDialog key={id} id={id} queue={data ?? []}
        reload={reload} close={() => setId("")} />}
    </div>
  );
}
