import { ReloadOutlined } from "@ant-design/icons";
import { Button, Empty, Grid, Modal, Table } from "antd";
import type { ReactNode } from "react";
import type { RequestDetail, RequestSummary } from "../api/types";
import { Money } from "./Money";
import { RequestDetailPanel } from "./RequestDetailPanel";
import { StatusTag, StepText } from "./StatusTag";

interface RequestTableProps {
  items: RequestSummary[];
  loading: boolean;
  emptyText: string;
  showEmployee?: boolean;
  action: string;
  onView: (id: string) => void;
}

/** 我的报销、审批和出纳共用列与操作位置。各页仍按各自权限请求数据。 */
export function RequestTable({ items, loading, emptyText, showEmployee, action, onView }: RequestTableProps) {
  // 作用：小屏把状态放到单号下方，第一屏同时看到单号、状态和金额。
  const compact = !Grid.useBreakpoint().sm;
  return (
    <Table<RequestSummary>
      rowKey="request_id"
      dataSource={items}
      loading={loading}
      pagination={false}
      scroll={{ x: (showEmployee ? 960 : 840) - (compact ? 100 : 0) }}
      locale={{ emptyText: loading ? null : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} /> }}
      columns={[
        { title: "报销单号", dataIndex: "request_id", width: compact ? 180 : undefined,
          render: (id, row) => <><strong>{id}</strong>{compact && <div><StatusTag status={row.status} /></div>}</> },
        { title: "报销金额（元）", dataIndex: "amount", align: "right", width: compact ? 178 : undefined,
          render: (amount) => <Money value={amount} /> },
        { title: "状态", dataIndex: "status", align: "center", hidden: compact, render: (status) => <StatusTag status={status} /> },
        ...(showEmployee ? [{ title: "报销人工号", dataIndex: "employee_id", width: 120 }] : []),
        { title: "提交时间", dataIndex: "created_at", render: (time: string) => time.replace("T", " ") },
        { title: "当前步骤", dataIndex: "current_step", render: (step) => <StepText step={step} /> },
        { title: "操作", align: "right", width: 120, render: (_, row) => (
          <Button type="link" onClick={() => onView(row.request_id)}>{action}</Button>
        ) },
      ]}
    />
  );
}

/** 手动刷新与自动轮询复用本页的授权查询。 */
export function RefreshButton({ onRefresh }: { onRefresh: () => void }) {
  return (
    <div className="refresh">
      <span>每 5 秒自动刷新</span>
      <span className="scroll-help">左右滑动查看更多</span>
      <Button icon={<ReloadOutlined />} onClick={onRefresh}>刷新</Button>
    </div>
  );
}

/** 详情正文可滚动，审批或付款操作由调用页按权限传入。 */
export function RequestModal({ detail, onClose, children }: {
  detail: RequestDetail | null;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Modal title="报销单详情" open={!!detail} width={880} footer={children ?? null}
      onCancel={onClose} className="request-modal" destroyOnHidden>
      {detail && <RequestDetailPanel detail={detail} />}
    </Modal>
  );
}
