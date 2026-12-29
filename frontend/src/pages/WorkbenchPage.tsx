import { ArrowRightOutlined, CalendarOutlined, FileAddOutlined, PieChartOutlined } from "@ant-design/icons";
import { Button, Card, Empty, List, Space, Spin } from "antd";
import { useCallback } from "react";
import type { PageProps } from "../App";
import { listRequests } from "../api/client";
import { Money } from "../components/Money";
import { RefreshButton, Retry } from "../components/RequestTable";
import { StatusTag, StepText } from "../components/StatusTag";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

/** 每个队列独立加载，兼任时一处查询失败不影响其余入口。 */
function Queue({ kind, navigate }: { kind: "mine" | "review" | "finance"; navigate: PageProps["navigate"] }) {
  const { user } = useRole();
  const id = user.employee_id;
  const mine = kind === "mine";
  const title = mine ? "我的报销" : kind === "review" ? "待我审批" : "待模拟付款";
  // 业务：本人进度、当前指派、仅待打款分别取数，不以全量可见记录推断待办。
  const load = useCallback(() => {
    if (kind === "finance") return listRequests("approved");
    return listRequests(undefined, kind === "mine" ? { employee_id: id } : { approver_id: id });
  }, [id, kind]);
  const { data, error, loading, reload } = useRecords(load, true);
  return (
    <Card title={title} extra={<RefreshButton onRefresh={reload} />}>
      {loading && <Spin aria-label="加载中" />}
      {error && <Retry error={error} reload={reload} />}
      {data && <>
        <div className="queue-actions">
          <Button type="primary" onClick={() => navigate({ key: kind })}>
            {mine ? "全部报销" : kind === "review" ? "进入审批中心" : "进入出纳端"}（{data.length}）<ArrowRightOutlined />
          </Button>
          {mine && (["returned", "in_review", "approved", "paid", "voided"] as const).map((status) => (
            <Button key={status} onClick={() => navigate({ key: kind, status })}>
              <StatusTag status={status} />{data.filter((row) => row.status === status).length}
            </Button>
          ))}
        </div>
        {data.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={mine ? "还没有报销单" : "暂无待办"} />
        ) : (
          <List dataSource={data.slice(0, 5)} header={<strong>{mine ? "最近提交" : "最近待办"}</strong>}
            renderItem={(row) => (
              <List.Item>
                <div className="queue-record">
                  <div>
                    <strong>{row.request_id}</strong>
                    <div className="muted">{row.created_at.replace("T", " ")}{!mine && " · 工号 " + row.employee_id}</div>
                  </div>
                  <div>
                    <StatusTag status={row.status} />
                    {row.status === "in_review" && <StepText step={row.current_step} />}
                    <div className="muted">
                      {row.review_count != null && <>需批注 {row.review_count} 项 </>}
                      {row.notice_count != null && <>提示 {row.notice_count} 项 </>}
                      {row.rejected_count != null && <>拒收 {row.rejected_count} 张</>}
                    </div>
                  </div>
                  <Money value={row.amount} />
                </div>
              </List.Item>
            )} />
        )}
      </>}
    </Card>
  );
}

const roleNames: Record<string, string> = {
  employee: "员工", reviewer: "直属上级", leader: "总经理", cashier: "出纳",
};

/** 权限决定业务入口与实际挂载的队列。运行模式只描述已接入的模拟服务。 */
export function WorkbenchPage({ navigate }: PageProps) {
  const { user, can } = useRole();
  return (
    <div className="page-stack workbench">
      <div className="workbench-intro">
        <div>
          <h2>{user.name}的工作台</h2>
          <div className="muted">{user.dept} · {user.employee_id} · {user.roles.map((role) => roleNames[role] ?? role).join("、")} · 模拟验真 · 模拟付款</div>
        </div>
        <Space wrap>
          {can("dashboard.overview") && <Button icon={<PieChartOutlined />} onClick={() => navigate({ key: "dashboard" })}>财务看板</Button>}
          {can("advance.create") && <Button icon={<CalendarOutlined />} onClick={() => navigate({ key: "advance" })}>事前申请</Button>}
          {can("reimburse.submit") && <Button type="primary" icon={<FileAddOutlined />} onClick={() => navigate({ key: "submit" })}>提交报销</Button>}
        </Space>
      </div>
      {can("requests.assigned") && <Queue kind="review" navigate={navigate} />}
      {can("requests.finance") && <Queue kind="finance" navigate={navigate} />}
      {can("requests.own") && <Queue kind="mine" navigate={navigate} />}
    </div>
  );
}
