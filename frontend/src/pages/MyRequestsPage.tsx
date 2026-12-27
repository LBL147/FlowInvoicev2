// 我的报销（报销端）—— 我提交的单据列表 + 状态跟踪 + 退回原因 + 处理失败的任务（可重试）
import { useCallback, useState } from "react";
import { Alert, App as AntApp, Button, Card, List, Space } from "antd";
import { getRequest, listRequests, listSubmissions, retrySubmission } from "../api/client";
import type { RequestDetail } from "../api/types";
import { RefreshButton, RequestModal, RequestTable } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { StatusTag } from "../components/StatusTag";
import { useRole } from "../context/RoleContext";

export function MyRequestsPage() {
  const { user, can } = useRole();
  const { message } = AntApp.useApp();
  const [current, setCurrent] = useState<RequestDetail | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);

  // 业务：失败的异步任务不生成报销单，仍需单独查询本人任务。
  const load = useCallback(() => Promise.all([
    listRequests(undefined, { employee_id: user.employee_id }),
    listSubmissions({ employeeId: user.employee_id, status: "failed" }),
  ]), [user.employee_id]);
  const { data, error, loading, reload } = useRecords(load, true);
  const [items, failures] = data ?? [[], []];

  const openDetail = async (id: string) => {
    try {
      setCurrent(await getRequest(id));
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  // 业务：沿用原任务编号重试，成功后重查任务和报销记录。
  const retryFailed = async (requestId: string) => {
    setRetrying(requestId);
    try {
      await retrySubmission(requestId);
      message.success("已重新投递，Agent 正在后台处理");
      reload();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRetrying(null);
    }
  };

  return (
    <div className="page-stack">
      <Card className="table-card" title="报销记录" extra={<RefreshButton onRefresh={reload} />}>
        {error ? <Alert showIcon type="error" message={error} /> : (
          <RequestTable items={items} loading={loading} emptyText="还没有报销单"
            action="查看详情" onView={openDetail} />
        )}
      </Card>
      <RequestModal detail={current} onClose={() => setCurrent(null)} />

      {/* 处理失败的任务：失败不产生报销单，仅在异步模式出现；重试后任务转 pending，成功会进入上方列表 */}
      {can("reimburse.submit") && failures.length > 0 && (
        <Card
          title="处理失败的任务"
        >
          <List
            dataSource={failures}
            renderItem={(s) => (
              <List.Item
                actions={[
                  <Button
                    key="retry"
                    size="small"
                    type="primary"
                    danger
                    loading={retrying === s.request_id}
                    onClick={() => retryFailed(s.request_id)}
                  >
                    重试
                  </Button>,
                ]}
              >
                <List.Item.Meta
                  title={
                    <Space wrap>
                      <span>{s.request_id}</span>
                      <StatusTag status="failed" />
                      <span className="muted">已尝试 {s.attempts} 次</span>
                    </Space>
                  }
                  description={`失败原因：${s.error?.message ?? s.error?.type ?? "未知错误"} · ${s.updated_at}`}
                />
              </List.Item>
            )}
          />
        </Card>
      )}
    </div>
  );
}
