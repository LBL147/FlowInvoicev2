import { useCallback, useState } from "react";
import { ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import { Button, Card, Descriptions, Empty, Form, Grid, Input, Modal, Pagination, Select, Table, Tag } from "antd";
import { listAudit } from "../api/client";
import type { AuditEvent, AuditFilters } from "../api/types";
import { Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import "./audit.css";

const colors: Record<string, string> = {
  success: "success", created: "success", failed: "error", denied: "warning", limited: "warning", not_found: "blue",
};
const options = (labels?: Record<string, string>) =>
  Object.entries(labels ?? {}).map(([value, label]) => ({ value, label }));

function identity(value: string | null) {
  if (value === "anonymous") return "未登录";
  if (value === "local-cli") return "本地命令行";
  return !value || value === "unknown" ? "未记录" : value;
}

/** 筛选草稿与生效查询分开，分页沿用上次提交条件。 */
export function AuditPage() {
  const [form] = Form.useForm<AuditFilters>();
  const mobile = !Grid.useBreakpoint().md;
  const [query, setQuery] = useState({ page: 1, size: 20, filters: {} as AuditFilters });
  const [detail, show] = useState<AuditEvent>();
  const load = useCallback(async () => ({
    ...await listAudit(query.filters, query.page, query.size), query,
  }), [query]);
  const { data, error, reload } = useRecords(load);
  const current = data?.query === query ? data : undefined;
  const loading = !error && !current;
  const filtered = Object.values(query.filters).some(value => value?.trim());
  const action = (code: string) => data?.actions[code] ?? "历史操作";
  const result = (code: string) => <Tag color={colors[code]}>{data?.results[code] ?? "未记录"}</Tag>;
  function search(filters: AuditFilters) {
    setQuery({ ...query, page: 1, filters });
  }

  return <div className="page-stack">
    <Card className="audit-search">
      <Form form={form} layout="vertical" onFinish={search} className="audit-filters">
        <Form.Item label="开始日期" name="start"><Input type="date" /></Form.Item>
        <Form.Item label="结束日期" name="end" dependencies={["start"]} rules={[{
          validator: (_, end) => end && form.getFieldValue("start") > end
            ? Promise.reject(new Error("结束日期不能早于开始日期")) : Promise.resolve(),
        }]}><Input type="date" /></Form.Item>
        <Form.Item label="操作人工号" name="actor"><Input allowClear placeholder="精确工号" maxLength={64} /></Form.Item>
        <Form.Item label="操作对象工号" name="target"><Input allowClear placeholder="精确工号" maxLength={64} /></Form.Item>
        <Form.Item label="操作类型" name="action">
          <Select allowClear showSearch optionFilterProp="label" virtual={false}
            placeholder="全部类型" options={options(data?.actions)} popupMatchSelectWidth={220} />
        </Form.Item>
        <Form.Item label="操作结果" name="result">
          <Select allowClear virtual={false} placeholder="全部结果" options={options(data?.results)} popupMatchSelectWidth={180} />
        </Form.Item>
        <div className="audit-actions">
          <Button type="primary" icon={<SearchOutlined />} htmlType="submit">查询</Button>
          <Button onClick={() => { form.resetFields(); search({}); }}>重置</Button>
        </div>
      </Form>
    </Card>
    <Card className="table-card audit-card" title="操作记录" extra={<div className="audit-actions">
      <span>{mobile ? "横滑查看详情" : "北京时间 · 最新在前"}</span>
      <Button aria-label="刷新" title="刷新" icon={<ReloadOutlined />} onClick={() => setQuery({ ...query })} />
    </div>}>
      {error ? <Retry error={error} reload={reload} /> : <>
        <Table rowKey="index" size="middle" loading={loading} pagination={false} scroll={{ x: 1070 }}
          dataSource={current?.items.map((item, index) => ({ ...item, index }))}
          locale={{ emptyText: loading ? "正在加载…" : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={filtered ? "没有符合条件的记录" : "暂无审计记录"} /> }}
          columns={[
            { title: "操作时间", dataIndex: "time", width: mobile ? 116 : 184, render: value => value ?? "未记录" },
            { title: "操作类型", dataIndex: "action", width: mobile ? 132 : 148, render: action },
            { title: "结果", dataIndex: "result", width: 116, render: result },
            { title: "操作人", dataIndex: "actor", width: 108, ellipsis: true, render: identity, className: "audit-person" },
            { title: "操作对象", dataIndex: "target", width: 116, ellipsis: true, render: identity, className: "audit-person" },
            { title: "摘要", dataIndex: "summary", render: value => <div className="audit-summary">{value}</div> },
            { title: "来源 / 关联单号", width: 172, render: (_, row) => <>{row.source}<small>{row.bill}</small></> },
            { title: "详情", width: 70, render: (_, row) =>
              <Button type="link" onClick={() => show(row)} aria-label={`查看第${row.index + 1}条详情`}>查看</Button> },
          ]} />
        {current && current.total > 0 && <div className="audit-pagination">
          <span aria-live="polite">共 {current.total} 条</span>
          <Pagination current={query.page} total={current.total} pageSize={query.size} responsive
            showSizeChanger={{ "aria-label": "每页条数" }} pageSizeOptions={[10, 20, 50, 100]} showLessItems
            onChange={(page, size) => setQuery({ ...query, page: size === query.size ? page : 1, size })} />
        </div>}
      </>}
    </Card>
    <Modal title="审计详情" open={!!detail} onCancel={() => show(undefined)} footer={null}>
      {detail && <Descriptions column={1} size="small" bordered className="audit-detail" items={[
        { key: "time", label: "操作时间", children: detail.time ?? "未记录" },
        { key: "actor", label: "操作人", children: identity(detail.actor) },
        { key: "target", label: "操作对象", children: identity(detail.target) },
        { key: "action", label: "操作类型", children: action(detail.action) },
        { key: "result", label: "操作结果", children: result(detail.result) },
        { key: "summary", label: "操作摘要", children: detail.summary },
        { key: "source", label: "记录来源", children: detail.source },
        { key: "bill", label: "关联单号", children: detail.bill ?? "—" },
      ]} />}
    </Modal>
  </div>;
}
