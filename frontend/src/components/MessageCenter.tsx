import { BellOutlined, ReloadOutlined } from "@ant-design/icons";
import { Alert, Badge, Button, Drawer, Empty, Pagination, Spin, Tag } from "antd";
import { useCallback, useRef, useState } from "react";
import { getInbox, getRequest, markRead } from "../api/client";
import type { InboxItem, RequestDetail } from "../api/types";
import { RequestModal, Retry } from "./RequestTable";
import { useRecords } from "./useRecords";

/** 关闭时只轮询计数。进入原单仍请求最新详情，知会消息没有操作入口。 */
export function MessageCenter() {
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState("");
  const load = useCallback(async () => ({ ...await getInbox(page), page }), [page]);
  const { data, error, reload } = useRecords(load, true);
  const current = data?.page === page ? data : undefined;
  const unread = data ? data.unread + " 条未读" : error ? "获取失败" : "加载中";

  async function read(item: InboxItem, open: boolean) {
    // 作用：标读后按钮会移除，先把焦点留在抽屉内，保证关闭详情后仍能用 Esc。
    refresh.current?.focus({ preventScroll: true });
    setBusy(true);
    setFailure("");
    try {
      if (!item.read_at) {
        await markRead(item.message_id);
        reload();
      }
      if (open) setDetail(await getRequest(item.request_id));
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Badge count={error ? "!" : data?.unread} offset={[-4, 4]} size="small">
      <Button className="message-bell" type="text" icon={<BellOutlined />} aria-label={"消息中心，" + unread}
        title={"消息中心 · " + unread} onClick={() => { setFailure(""); setPage(1); }} />
    </Badge>
    <Drawer title={"消息中心 · " + unread} width={460} open={page > 0} rootClassName="inbox"
      onClose={() => { if (!busy) setPage(0); }} destroyOnHidden
      extra={<Button ref={refresh} type="text" aria-label="刷新消息" icon={<ReloadOutlined />} onClick={reload} />}>
      {failure && <Alert showIcon type="error" message={failure} />}
      {error ? <Retry error={error} reload={() => { refresh.current?.focus(); reload(); }} /> : !current ? <Spin /> :
        !current.total ? <Empty description="暂无个人消息" /> : <>
          {current.items.map(item => (
            <article key={item.message_id} className="inbox-item">
              <div>
                {item.read_at ? <Tag>已读</Tag> : <Tag color="cyan">未读</Tag>}
                <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString("zh-CN", { hour12: false })}</time>
              </div>
              <p>{item.title}</p>
              {!item.can_open && <span className="muted">仅供知会</span>}
              <div className="inbox-actions">
                {!item.read_at && <Button size="small" disabled={busy} onClick={() => read(item, false)}>标为已读</Button>}
                {item.can_open && <Button type="link" size="small" disabled={busy}
                  onClick={() => read(item, true)}>查看单据</Button>}
              </div>
            </article>
          ))}
          <Pagination size="small" current={page} total={current.total} pageSize={10} disabled={busy}
            hideOnSinglePage showSizeChanger={false} onChange={setPage} />
        </>}
      <RequestModal detail={detail} onClose={() => setDetail(null)} />
    </Drawer>
  </>;
}
