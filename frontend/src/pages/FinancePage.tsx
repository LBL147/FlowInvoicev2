// 出纳端（财务）—— 待打款清单 + 确认打款
// 业务：审批≠支付——财务不参与审批，仅在 approved 后执行打款；确认后单据 approved → paid
import { useCallback, useState } from "react";
import { Card, Spin, Tabs } from "antd";
import { listRequests } from "../api/client";
import { ActionDialog } from "../components/ActionDialog";
import { RefreshButton, RequestTable, Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";

export function FinancePage() {
  const [id, setId] = useState("");

  // 业务：出纳只查询已批准和已打款的队列。
  const load = useCallback(() => Promise.all([listRequests("approved"), listRequests("paid")]), []);
  const { data, error, loading, reload } = useRecords(load, true);
  const [pending, paid] = data ?? [[], []];

  return (
    <div className="page-stack">
      <Card className="table-card" title="模拟付款记录" extra={<RefreshButton onRefresh={reload} />}>
        {error ? <Retry error={error} reload={reload} /> : !data ? (
          <div className="queue-loading muted" role="status"><Spin size="small" />正在加载付款记录…</div>
        ) : (
          <Tabs items={[
            {
              key: "pending", label: `待打款（${pending.length}）`,
              children: <RequestTable items={pending} loading={loading} emptyText="暂无待打款单据（审批通过后进入此处）"
                showEmployee action="查看" onView={setId} />,
            },
            {
              key: "paid", label: `已打款（${paid.length}）`,
              children: <RequestTable items={paid} loading={loading} emptyText="暂无已打款单据"
                showEmployee action="查看" onView={setId} />,
            },
          ]} />
        )}
      </Card>
      {id && <ActionDialog key={id} id={id} queue={[...pending, ...paid]} finance
        reload={reload} close={() => setId("")} />}
    </div>
  );
}
