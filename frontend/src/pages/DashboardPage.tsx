import { ArrowDownOutlined, FileExcelOutlined, FilePdfOutlined, ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Card, DatePicker, Empty, Input, Select, Spin, Table } from "antd";
import dayjs from "dayjs";
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { exportDashboard, getDashboardDetails, getDashboardOverview, getRequest } from "../api/client";
import type { DashboardDetails, DashboardFilters, DashboardMetric, DashboardOverview, DashboardQuery, ReportFormat } from "../api/types";
import { Money } from "../components/Money";
import { RequestModal, Retry } from "../components/RequestTable";
import { StatusTag } from "../components/StatusTag";
import { useRecords } from "../components/useRecords";

// 作用：只有进入看板并取得汇总后才加载 ECharts。
const DashboardCharts = memo(lazy(() => import("../components/DashboardCharts")));
const titles = { in_review: "审批中", approved: "待付款", paid: "已付款", needs_comment: "需复核单数" };
const groupName = (group: string) => group === "travel" ? "差旅" : group;
const timestamp = (iso: string) => iso.slice(0, 19).replace("T", " ");

/** 业务：只传看板已生效的条件，不带分页。切换账号或筛选后忽略迟到的下载。 */
function ReportButtons({ data }: { data: DashboardOverview | DashboardDetails }) {
  const [busy, setBusy] = useState<ReportFormat>();
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const metric = "metric" in data ? data.metric : undefined;
  const label = metric ? "明细" : "汇总";
  async function download(format: ReportFormat) {
    setBusy(format);
    setError("");
    try {
      const file = await exportDashboard({ month: data.month, dept: data.dept ?? undefined,
        expense_group: data.expense_group ?? undefined, metric, format });
      if (!active.current) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = `FlowInvoice-${data.month}-${metric ? titles[metric] : "财务"}${label}.${format}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (reason) {
      if (active.current) setError(reason instanceof Error ? reason.message : "导出失败，请重试");
    } finally {
      if (active.current) setBusy(undefined);
    }
  }
  return <div className="dashboard-export">
    <Button icon={<FileExcelOutlined />} disabled={!!busy} loading={busy === "xlsx"}
      onClick={() => download("xlsx")}>{label} Excel</Button>
    <Button icon={<FilePdfOutlined />} disabled={!!busy} loading={busy === "pdf"}
      onClick={() => download("pdf")}>{label} PDF</Button>
    {error && <Alert type="error" showIcon message={error} />}
  </div>;
}

/** 业务：每次打开都按当前会话重新鉴权，只读复用逐票详情和助手。 */
function Original({ id, close }: { id: string; close: () => void }) {
  const load = useCallback(() => getRequest(id), [id]);
  const { data, error, reload } = useRecords(load);
  if (error) return <Retry error={error} reload={reload} />;
  return data ? <RequestModal detail={data} onClose={close} /> : <Spin aria-label="读取原单" />;
}

/** 明细按服务端分页，全量条数和金额不受当前页影响。 */
function Details({ query, paginate }: { query: DashboardQuery; paginate: (page: number, size: number) => void }) {
  const load = useCallback(() => getDashboardDetails(query), [query]);
  const { data, error, reload } = useRecords(load);
  const [id, setId] = useState("");
  if (error) return <Retry error={error} reload={reload} />;
  if (!data) return <Spin aria-label="加载明细" />;
  return (
    <Card className="table-card dashboard-details">
      <div className="dashboard-summary">
        <strong>{titles[data.metric]}明细</strong>
        <span>共 {data.total} 单 · 全量合计 <Money value={Number(data.total_amount)} /></span>
        <span className="muted">{data.scope} · {data.dept || "全部部门"} · {groupName(data.expense_group || "全部费用组")}
          {data.metric === "paid" && " · " + data.month} · {timestamp(data.as_of)}</span>
        <ReportButtons data={data} />
      </div>
      {id && <Original key={id} id={id} close={() => setId("")} />}
      <Table<DashboardDetails["items"][number]> rowKey="request_id" dataSource={data.items}
        scroll={{ x: 820 }} size="middle"
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前条件下暂无单据" /> }}
        pagination={{ current: data.page, pageSize: data.page_size, total: data.total, showSizeChanger: true,
          pageSizeOptions: [1, 5, 10, 20, 50], onChange: paginate }}
        columns={[
          { title: "报销单号", dataIndex: "request_id", width: 184, render: (rid) =>
            <Button type="link" onClick={() => setId(rid)}>{rid}</Button> },
          { title: "有效金额（元）", dataIndex: "amount", align: "right", width: 146,
            render: amount => <Money value={Number(amount)} /> },
          { title: "状态", dataIndex: "status", render: status => <StatusTag status={status} /> },
          { title: "提交部门", dataIndex: "dept" },
          { title: "费用组", dataIndex: "expense_group", render: groupName },
          { title: "付款时间（北京）", dataIndex: "payment_time", width: 190,
            render: time => time ? timestamp(time) : "—" },
        ]} />
    </Card>
  );
}

interface Selection {
  selected: DashboardMetric;
  onSelect: (metric: DashboardMetric) => void;
}

/** 四卡按服务端授权选择明细，月份只限定已付款，存量始终显示查询时点。 */
function Overview({ data, selected, onSelect }: Selection & { data: DashboardOverview }) {
  const allowed = data.drilldown_metrics;
  const metric = allowed.includes(selected) ? selected : allowed[0];
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(10);
  const detail = useRef<HTMLDivElement>(null);
  const basis = {
    in_review: "当前在审单有效金额", approved: "已批准且尚未付款",
    paid: data.month + " 按付款时间", needs_comment: "在审且需批注，按单去重",
  };
  // 业务：明细锁定汇总实际生效的月份，避免跨月零点两次查询错月。
  const query = { month: data.month, dept: data.dept ?? undefined, expense_group: data.expense_group ?? undefined,
    metric, page, page_size: size };
  function drill(key: DashboardMetric) {
    onSelect(key);
    setPage(1);
    detail.current?.focus({ preventScroll: true });
    detail.current?.scrollIntoView({ block: "start" });
  }
  return <>
    <div className="dashboard-scope">
      <span className="muted">{data.scope} · {data.dept || "全部部门"} · {groupName(data.expense_group || "全部费用组")}
       · 统计截至 {timestamp(data.as_of)}（北京时间）</span>
      <ReportButtons data={data} />
    </div>
    <div className="dashboard-metrics">
      {(Object.keys(titles) as DashboardMetric[]).map(key => {
        const accessible = allowed.includes(key);
        const content = <>
          <span>{titles[key]} {accessible && <ArrowDownOutlined />}</span>
          <strong>{key === "needs_comment" ? data.metrics[key] + " 单" : <Money value={Number(data.metrics[key])} />}</strong>
          <small>{basis[key]}</small>
        </>;
        return accessible ? (
          <button type="button" key={key} className="dashboard-metric" aria-pressed={metric === key}
            aria-label={"查看" + titles[key] + "明细"} onClick={() => drill(key)}>{content}</button>
        ) : <div key={key} className="dashboard-metric">{content}</div>;
      })}
    </div>
    <Suspense fallback={<Spin aria-label="加载图表" />}><DashboardCharts data={data} /></Suspense>
    <div ref={detail} tabIndex={-1} className="dashboard-drill" aria-label="单据明细" role="region">
      {allowed.includes(metric) ? (
        <Details key={JSON.stringify(query)} query={query} paginate={(next, limit) => {
          setPage(limit === size ? next : 1);
          setSize(limit);
        }} />
      ) : <Alert showIcon type="info" message="当前账号仅可查看汇总，无单据明细权限" />}
    </div>
  </>;
}

/** 筛选或刷新时卸载旧结果，忽略迟到的汇总、分页和原单响应。 */
function Results({ filters, ...selection }: Selection & { filters: DashboardFilters }) {
  const load = useCallback(() => getDashboardOverview(filters), [filters]);
  const { data, error, reload } = useRecords(load);
  if (error) return <Retry error={error} reload={reload} />;
  return data ? <Overview data={data} {...selection} /> : <Spin aria-label="加载财务看板" />;
}

/** 切页后重新查询，审批、付款后的数字完全以本次服务器响应为准。 */
export function DashboardPage() {
  const [filters, setFilters] = useState<DashboardFilters>({});
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<DashboardMetric>("paid");
  const department = useRef("");
  // 作用：搜索、换月、切换费用组和手动刷新都应用当前部门，保留指标并重置分页。
  function apply(change: DashboardFilters = {}) {
    setFilters({ ...filters, ...change, dept: department.current.trim() || undefined });
    setRevision(n => n + 1);
  }
  return (
    <div className="page-stack dashboard">
      <div className="dashboard-filters">
        <label htmlFor="paid-month">付款月</label>
        <DatePicker id="paid-month" picker="month" placeholder="企业当月"
          value={filters.month ? dayjs(filters.month) : null}
          onChange={value => apply({ month: value?.format("YYYY-MM") })} />
        <Input.Search aria-label="提交部门" placeholder="部门全称" allowClear maxLength={128}
          onChange={event => { department.current = event.target.value; }}
          onSearch={value => { department.current = value; apply(); }} />
        <Select aria-label="费用组" value={filters.expense_group || ""}
          onChange={group => apply({ expense_group: group || undefined })}
          options={[{ value: "", label: "全部费用组" }, { value: "travel", label: "差旅" },
            { value: "未知（旧单）", label: "未知（旧单）" }]} />
        <Button icon={<ReloadOutlined />} onClick={() => apply()}>刷新看板</Button>
      </div>
      <Results key={revision} filters={filters} selected={selected} onSelect={setSelected} />
    </div>
  );
}
