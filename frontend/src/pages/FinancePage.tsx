// 出纳端（财务）—— 待打款清单 + 确认打款
// 业务：审批≠支付——财务不参与审批，仅在 approved 后执行打款；确认后单据 approved → paid
import { useCallback, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input, Tabs } from "antd";
import { getRequest, listRequests, pay } from "../api/client";
import type { RequestDetail } from "../api/types";
import { RefreshButton, RequestModal, RequestTable } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

export function FinancePage() {
  const { can } = useRole();
  const { message } = AntApp.useApp();
  const [current, setCurrent] = useState<RequestDetail | null>(null);
  const [comment, setComment] = useState("");
  const [acting, setActing] = useState(false);

  // 业务：出纳只查询已批准和已打款的队列。
  const load = useCallback(() => Promise.all([listRequests("approved"), listRequests("paid")]), []);
  const { data, error, loading, reload } = useRecords(load, true);
  const [pending, paid] = data ?? [[], []];

  const openDetail = async (id: string) => {
    try {
      setCurrent(await getRequest(id));
      setComment("");
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  const confirmPay = async () => {
    if (!current) return;
    setActing(true);
    try {
      await pay(current.request_id, { comment });
      message.success("已确认模拟打款，报销人已收到到账通知");
      setCurrent(null);
      reload();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="page-stack">
      <Card className="table-card" title="模拟付款记录" extra={<RefreshButton onRefresh={reload} />}>
        {error ? <Alert showIcon type="error" message={error} /> : (
          <Tabs items={[
            {
              key: "pending", label: `待打款（${pending.length}）`,
              children: <RequestTable items={pending} loading={loading} emptyText="暂无待打款单据（审批通过后进入此处）"
                showEmployee action="查看" onView={openDetail} />,
            },
            {
              key: "paid", label: `已打款（${paid.length}）`,
              children: <RequestTable items={paid} loading={loading} emptyText="暂无已打款单据"
                showEmployee action="查看" onView={openDetail} />,
            },
          ]} />
        )}
      </Card>
      <RequestModal detail={current} onClose={() => setCurrent(null)}>
        {current?.status === "approved" && can("payment.confirm") && (
          <div className="decision">
            <label htmlFor="comment">打款备注（可选）</label>
            <Input.TextArea id="comment" rows={2} value={comment} onChange={(e) => setComment(e.target.value)}
              placeholder="填写转账流水号等备注" />
            <div className="form-actions">
              <Button type="primary" loading={acting} onClick={confirmPay}>确认模拟打款</Button>
            </div>
          </div>
        )}
      </RequestModal>
    </div>
  );
}
