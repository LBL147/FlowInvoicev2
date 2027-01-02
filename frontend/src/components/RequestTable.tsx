import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Empty, Grid, Modal, Table } from "antd";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { RequestDetail, RequestSummary } from "../api/types";
import { Money } from "./Money";
import { RequestDetailPanel, RequestHeader } from "./RequestDetailPanel";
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
        { title: "提交时间", dataIndex: "created_at", width: compact ? 130 : undefined,
          render: (time: string) => time.replace("T", " ") },
        { title: "当前步骤", dataIndex: "current_step", render: (step) => <StepText step={step} /> },
        { title: "操作", align: "right", width: 120, render: (_, row) => (
          <Button type="link" onClick={() => onView(row.request_id)}>{action}</Button>
        ) },
      ]}
    />
  );
}

/** 失败时保留服务端原因，只重试读取当前授权范围。 */
export function Retry({ error, reload }: { error: string; reload: () => void }) {
  return <Alert type="error" showIcon message={error} action={<Button onClick={reload}>重试</Button>} />;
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
export function RequestModal({ detail, onClose, children, returnToRefresh = false }: {
  detail: RequestDetail | null;
  onClose: () => void;
  children?: ReactNode;
  returnToRefresh?: boolean;
}) {
  // 作用：详情会随队列行直接卸载。优先回到原按钮，办结移出列表后回到刷新入口。
  const open = !!detail;
  // 业务：审批或付款已成功时，慢请求可能尚未移除原待办，不能把焦点交给即将消失的行。
  const completed = useRef(returnToRefresh);
  useLayoutEffect(() => { completed.current = returnToRefresh; }, [returnToRefresh]);
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = document.activeElement;
    // 作用：不依赖过渡动画结束事件，首帧即可用 Tab 浏览或按 Esc 关闭。
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(".request-modal .ant-modal-close")?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const fallback = document.querySelector<HTMLElement>(".refresh button, .dashboard-filters > button");
        const activeTrigger = trigger instanceof HTMLElement && trigger.offsetWidth && trigger !== document.body;
        (activeTrigger && !completed.current ? trigger : fallback)?.focus();
      });
    };
  }, [open]);
  return (
    <Modal title={detail && <RequestHeader detail={detail} />} open={open} width={1080} centered footer={children ?? null}
      onCancel={onClose} className="request-modal" destroyOnHidden>
      {detail && <RequestDetailPanel detail={detail} inModal />}
    </Modal>
  );
}
