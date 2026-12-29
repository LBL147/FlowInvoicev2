import { Card, Empty, theme } from "antd";
import { BarChart, PieChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { init, use, type EChartsCoreOption } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import type { DashboardOverview } from "../api/types";
import { Money, YUAN } from "./Money";

use([BarChart, PieChart, GridComponent, TooltipComponent, SVGRenderer]);

/** 跟随侧栏、视口及容器宽度重排，切页或换人时释放图表和观察器。 */
function Chart({ option, label }: { option: EChartsCoreOption; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = host.current!;
    const chart = init(node, undefined, { renderer: "svg" });
    chart.setOption({ ...option, animation: false });
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(node);
    return () => { observer.disconnect(); chart.dispose(); };
  }, [option]);
  return <div className="dashboard-chart" ref={host} role="img" aria-label={label} />;
}

/** 业务：月份补零与入审票分类均来自同一份汇总，图形只映射金额，不重新分摊。 */
export default function DashboardCharts({ data }: { data: DashboardOverview }) {
  const { token } = theme.useToken();
  const { trend, categories } = data;
  const colors = [token.colorPrimary, token.colorInfo, token.colorWarning, "#7059ab", "#488ca6", "#ad5167"];
  const textStyle = { fontFamily: token.fontFamily, color: token.colorTextSecondary };
  const tooltip = { confine: true, renderMode: "richText", valueFormatter: (value: number) => "¥" + YUAN.format(value) };
  return (
    <div className="dashboard-charts">
      <Card title="近六个月已付款" extra={<span className="muted">单位 · 元</span>}>
        <Chart label={trend.map(t => t.month + " 已付 " + t.amount + " 元").join("，")} option={{
          textStyle, tooltip,
          grid: { top: 22, right: 16, bottom: 4, left: 0, containLabel: true },
          xAxis: { type: "category", data: trend.map(t => t.month), axisTick: { show: false },
            axisLabel: { interval: 0, color: token.colorTextSecondary, formatter: (month: string) => month.slice(5) + "月" },
            axisLine: { lineStyle: { color: token.colorBorder } } },
          yAxis: { type: "value", splitNumber: 3, splitLine: { lineStyle: { color: token.colorBorderSecondary } } },
          series: [{ type: "bar", barMaxWidth: 38, itemStyle: { borderRadius: [5, 5, 0, 0] },
            data: trend.map((t, index) => ({ value: Number(t.amount),
              itemStyle: { color: index === trend.length - 1 ? token.colorPrimary : token.colorPrimaryHover } })),
            label: { show: true, position: "top", color: token.colorText,
              formatter: ({ value }: { value: number }) => YUAN.format(value) },
            labelLayout: { hideOverlap: true } }],
        }} />
      </Card>
      <Card title="已付票种分布" extra={<span className="muted">{data.month}</span>}>
        {categories.length ? (
          <div className="dashboard-distribution">
            <Chart label="当月已付票种占比" option={{
              color: colors, textStyle, tooltip,
              series: [{ type: "pie", radius: ["56%", "88%"], label: { show: false },
                itemStyle: { borderColor: token.colorBgContainer, borderWidth: 2 },
                data: categories.map(c => ({ name: c.invoice_type, value: Number(c.amount) })) }],
            }} />
            <ul>{categories.map((c, i) => (
              <li key={c.invoice_type}>
                <i style={{ background: colors[i % colors.length] }} />{c.invoice_type}
                <Money value={Number(c.amount)} />
              </li>
            ))}</ul>
          </div>
        ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选月暂无付款" />}
      </Card>
    </div>
  );
}
