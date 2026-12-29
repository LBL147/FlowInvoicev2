// 我的报销（报销端）—— 我提交的单据列表 + 状态跟踪 + 退回原因 + 处理失败的任务（可重试）
import { useCallback, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input, List, Select, Space } from "antd";
import { getRequest, listRequests, listSubmissions, retrySubmission } from "../api/client";
import type { PageProps } from "../App";
import type { ProcessStatus, RequestDetail } from "../api/types";
import { RefreshButton, RequestModal, RequestTable, Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { StatusTag } from "../components/StatusTag";
import { useRole } from "../context/RoleContext";

/** 只在本人记录中搜索，打开原单时重新请求授权详情。 */
export function MyRequestsPage({ target, navigate }: PageProps) {
  const { user, can } = useRole();
  const { message } = AntApp.useApp();
  const [status, setStatus] = useState<ProcessStatus | undefined>(target.status);
  const [query, setQuery] = useState(target.requestId ?? "");
  const detailQuery = useRef(0);
  const [opening, setOpening] = useState(false);
  const [current, setCurrent] = useState<RequestDetail | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);

  // 业务：失败的异步任务不生成报销单，仍需单独查询本人任务。
  const load = useCallback(() => listRequests(undefined, { employee_id: user.employee_id }), [user.employee_id]);
  const { data, error, loading, reload } = useRecords(load, true);
  const loadFailures = useCallback(() => listSubmissions({ employeeId: user.employee_id, status: "failed" }), [user.employee_id]);
  const jobs = useRecords(loadFailures, true);
  const items = (data ?? []).filter((row) => (!status || row.status === status)
    && row.request_id.toLowerCase().includes(query.trim().toLowerCase()));

  const openDetail = async (id: string) => {
    // 作用：忽略关闭弹窗前的旧请求，换单时重新聚焦新弹窗。
    const version = ++detailQuery.current;
    setOpening(true);
    try {
      const detail = await getRequest(id);
      if (version === detailQuery.current) setCurrent(detail);
    } catch (e) {
      if (version === detailQuery.current) message.error((e as Error).message);
    } finally {
      if (version === detailQuery.current) setOpening(false);
    }
  };

  // 业务：沿用原任务编号重试，成功后重查任务和报销记录。
  const retryFailed = async (requestId: string) => {
    setRetrying(requestId);
    try {
      const task = await retrySubmission(requestId);
      message.success(`已重新投递任务 ${task.request_id}`);
      jobs.reload();
      reload();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRetrying(null);
    }
  };

  return (
    <div className="page-stack">
      <Card className="table-card" title="报销记录" extra={<RefreshButton onRefresh={() => { reload(); jobs.reload(); }} />}>
        <div className="record-filters">
          <Select aria-label="报销状态" allowClear placeholder="全部状态" value={status} onChange={setStatus}
            options={["returned", "in_review", "approved", "paid", "voided"].map((value) => ({
              value, label: <StatusTag status={value} />,
            }))} />
          <Input allowClear aria-label="报销单号" placeholder="搜索报销单号" value={query} onChange={(e) => setQuery(e.target.value)} />
          <Button onClick={() => { setStatus(undefined); setQuery(""); }}>清除筛选</Button>
        </div>
        {error ? <Retry error={error} reload={reload} /> : (
          <RequestTable items={items} loading={loading || opening}
            emptyText={status || query ? "没有符合筛选条件的报销单" : "还没有报销单"}
            action="查看详情" onView={openDetail} />
        )}
      </Card>
      <RequestModal key={current?.request_id} detail={current} onClose={() => {
        detailQuery.current++;
        setOpening(false);
        setCurrent(null);
      }}>
        {current?.parent_request_id && (
          <Button loading={opening} onClick={() => openDetail(current.parent_request_id!)}>
            查看原单 {current.parent_request_id}
          </Button>
        )}
        {current?.status === "returned" && current.allowed_actions?.includes("resubmit")
          && can("reimburse.submit") && can("reimburse.resubmit") && (
          <Button type="primary" disabled={opening} onClick={() => navigate({ key: "submit", parentId: current.request_id })}>
            补正重提
          </Button>
        )}
      </RequestModal>

      {/* 处理失败的任务：失败不产生报销单，仅在异步模式出现；重试后任务转 pending，成功会进入上方列表 */}
      {jobs.error && <Alert type="error" message={jobs.error} action={<Button onClick={jobs.reload}>重试查询任务</Button>} />}
      {!!jobs.data?.length && (
        <Card title="处理失败的任务">
          <List
            dataSource={jobs.data}
            renderItem={(s) => (
              <List.Item
                actions={can("reimburse.submit") ? [
                  <Button
                    key="retry"
                    size="small"
                    type="primary"
                    danger
                    disabled={!!retrying}
                    loading={retrying === s.request_id}
                    onClick={() => retryFailed(s.request_id)}
                  >
                    重试
                  </Button>,
                ] : []}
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
