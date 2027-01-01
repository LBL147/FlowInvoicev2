import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { Alert, Button, Card, Tag } from "antd";
import type { InvoiceData, RejectedTicket, RequestDetail, RiskItem, TicketEvidence } from "../api/types";
import { originalUrl, previewText } from "../api/client";
import { useRole } from "../context/RoleContext";
import { Money } from "./Money";
import { StatusTag } from "./StatusTag";

/** 仅在当前授权详情内按精确引用定位。未命中时由调用方提示引用失效。 */
export interface EvidenceHandle {
  locate: (reference: string) => boolean;
}

/** 作用：切票时按原件键重新挂载，迟到的响应不能显示到另一张票。 */
function OriginalPreview({ id, objectKey }: { id: string; objectKey?: string }) {
  const { can } = useRole();
  const [content, setContent] = useState<string>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  if (!can("originals.read")) return <span className="muted">当前账号无原件查看权限</span>;
  if (!objectKey) return <span className="muted">暂无可用原件</span>;
  const url = originalUrl(id, objectKey);

  async function toggle() {
    if (content !== undefined) return setContent(undefined);
    setLoading(true);
    setError("");
    try {
      setContent(await previewText(url));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  return <>
    <div className="original-actions">
      {/\.(txt|xml)$/i.test(objectKey) && <Button size="small" loading={loading} onClick={toggle}>
        {content === undefined ? "预览原件" : "收起预览"}
      </Button>}
      <a href={url} target="_blank" rel="noreferrer">查看原件 ↗</a>
    </div>
    {error && <Alert type="warning" message={error} showIcon />}
    {content !== undefined && <pre className="original-text" tabIndex={0}>{content}</pre>}
  </>;
}

/** 票池查重和模拟验真分列，早退时不臆测没有执行的检查。 */
function TicketSource({ ticket }: { ticket: TicketEvidence }) {
  if (!ticket.ticket_ref) return null;
  const verify = { passed: "通过", failed: "未通过", skipped: "未执行" };
  const pool = { unique: "未重复", duplicate: "已占用", skipped: "未执行" };
  const methods: Record<string, string> = { regex: "文本提取", xml: "XML", ocr: "图片识别", llm: "模型提取" };
  return (
    <div style={{ color: "var(--ant-color-text-secondary)", overflowWrap: "anywhere" }}>
      {ticket.method ? methods[ticket.method] ?? ticket.method : "未识别"}
      {ticket.mock_verification && " · 模拟验真" + verify[ticket.mock_verification]}
      {ticket.active_invoice_check && " · 活动票号" + pool[ticket.active_invoice_check]}
    </div>
  );
}

/** 只格式化后端结构化结果，两个维度的差额分别展示。 */
function RiskValues({ item, requestId }: { item: RiskItem; requestId: string }) {
  if (item.rule_id === "R01" && item.limit != null) return (
    <>
      相似报销 · 门槛 <Money value={Number(item.limit)} />
      {item.observed == null ? " · 仅展示有权查看的记录" : <>，同日累计 <Money value={Number(item.observed)} /></>}
      {item.matches?.map((match) => (
        <div key={match.request_id}>
          {match.request_id === requestId ? "本单" : "关联单 " + match.request_id}
          {" · "}<Money value={Number(match.amount)} />
          {match.tickets.map((ticket, index) => (
            <span key={ticket.ticket_ref ?? index}>
              {" · "}{ticket.ticket_ref ? "第 " + ticket.ticket_ref.split("#")[1] + " 张" : "旧票"}
              {match.tickets.length > 1 && <> <Money value={Number(ticket.amount)} /></>}
            </span>
          ))}
        </div>
      ))}
    </>
  );
  if (item.action === "not_applicable" || item.observed == null || item.limit == null) return null;
  if (item.rule_id === "T02") return <>{item.grade} · 高铁 {item.observed}，可报至 {item.limit}</>;
  if (item.rule_id === "R02" && item.face_amount != null && item.difference != null && item.ratio != null) return (
    <>申报 <Money value={Number(item.observed)} />，票面 <Money value={Number(item.face_amount)} />
      ，差额 <Money value={Number(item.difference)} />（{(Number(item.ratio) * 100).toFixed(2)}%，阈值 {Number(item.limit) * 100}%）</>
  );
  if (item.rule_id !== "T01" && item.rule_id !== "BUD01") return null;
  return (
    <>{item.rule_id === "BUD01" ? "累计使用" : "单晚最高"} <Money value={Number(item.observed)} />
      ，上限 <Money value={Number(item.limit)} />
      {item.difference != null && <>，超出 <Money value={Number(item.difference)} /></>}</>
  );
}


/** 业务：旧单无引用时只显示已有票面，不生成伪造的证据编号。 */
interface Ticket extends TicketEvidence {
  invoice: InvoiceData | RejectedTicket;
  rejection?: RejectedTicket;
  objectKey?: string;
}

function orderedTickets(detail: RequestDetail) {
  const accepted: Ticket[] = (detail.tickets ?? []).map((t) => ({
    ...t, invoice: t.invoice_data, objectKey: t.invoice_input?.object_key,
  }));
  if (!accepted.length && detail.invoice_data) {
    accepted.push({ invoice: detail.invoice_data, objectKey: detail.original_key ?? undefined });
  }
  const rejected = (detail.rejected ?? []).map((t) => ({
    ...t, invoice: t, rejection: t, objectKey: t.invoice_input?.object_key,
  }));
  // 作用：拒收票可能夹在两张有效票之间，保留服务端上传序号。
  return accepted.concat(rejected).sort((a, b) => (a.upload_index ?? 0) - (b.upload_index ?? 0));
}

/** XML 中不能解析为数字的明细原文照录，避免把缺失值显示为零。 */
function lineMoney(value: number | string | null) {
  return typeof value === "string" ? value : <Money value={value} />;
}

function TicketDetail({ ticket, detail }: { ticket: Ticket; detail: RequestDetail }) {
  const { invoice, rejection } = ticket;
  return <>
    <div className="ticket-title">
      <b>{ticket.upload_index && "第 " + ticket.upload_index + " 张 · "}{invoice.invoice_type || "票种未识别"}</b>
      <Money value={invoice.amount} />
    </div>
    <div>{invoice.invoice_no || "未识别票号"} · {invoice.date || "日期未知"}</div>
    {"title" in invoice && <>
      <div>{[invoice.title, invoice.seller_name, invoice.seat_class].filter(Boolean).join(" · ")}</div>
      {invoice.line_items?.map((line, index) => <div className="line-item" key={index}>
        明细 {index + 1} · {line.name} · 数量 {line.quantity ?? "—"} · 单价 {lineMoney(line.unit_price)} · 金额 {lineMoney(line.amount)}
      </div>)}
      {!detail.risk_report && invoice.risk_flags?.map((flag) => <div key={flag}><StatusTag status="notice" /> {flag}</div>)}
    </>}
    <TicketSource ticket={ticket} />
    {rejection && <Alert type="error" showIcon
      message={<>{rejection.rule_id} {rejection.field} · {rejection.message}</>}
      description={rejection.suggestion && "建议：" + rejection.suggestion} />}
    <OriginalPreview key={ticket.objectKey} id={detail.request_id} objectKey={ticket.objectKey} />
  </>;
}

/** 保留整单风险概览，切换票面时突出对应检查。条款只链接到本单快照和实际检索结果。 */
export const RiskEvidencePanel = forwardRef<EvidenceHandle, { detail: RequestDetail }>(function RiskEvidencePanel({ detail }, ref) {
  const report = detail.risk_report;
  const tickets = orderedTickets(detail);
  const rejected = detail.rejected ?? [];
  const firstRisk = report?.items.find((i) => i.ticket_ref && i.action === "comment_required");
  const [selected, setSelected] = useState(Math.max(0, tickets.findIndex((t) => t.ticket_ref === firstRisk?.ticket_ref)));
  const ticket = tickets[selected];
  const preview = useRef<HTMLDivElement>(null);
  const clauses = useRef<HTMLDivElement>(null);
  const basis = detail.policy_basis ?? [];
  const policy = report?.policy;
  const refs = new Set([...basis.map((b) => b.clause_id), ...(report?.items.map((i) => i.clause_ref) ?? [])]);
  if (policy) refs.add(policy.clause_refs.exception);

  function choose(index: number) {
    setSelected(index);
    preview.current?.focus({ preventScroll: true });
    preview.current?.scrollIntoView({ block: "nearest" });
  }
  function locate(reference: string) {
    const index = tickets.findIndex((t) => t.ticket_ref === reference);
    if (index >= 0) {
      choose(index);
      return true;
    }
    const match = Array.from(clauses.current?.querySelectorAll<HTMLElement>("[data-clause]") ?? [])
      .find((node) => node.dataset.clause === reference);
    match?.focus({ preventScroll: true });
    match?.scrollIntoView({ block: "center" });
    return !!match;
  }
  useImperativeHandle(ref, () => ({ locate }));

  return <div className="risk-evidence">
    {ticket && <div className="evidence-grid">
      <div className="ticket-list" role="group" aria-label="上传票据">
        <b>票据明细 · {tickets.length - rejected.length} 张入审 · {rejected.length} 张拒收</b>
        {tickets.map((t, index) => <button key={t.ticket_ref ?? index} type="button" aria-pressed={selected === index}
          onClick={() => choose(index)}>
          <span>{t.upload_index && <b>#{t.upload_index} </b>}<span>{t.file_name || t.invoice.invoice_no || "票据"}</span></span>
          <span className="ticket-title">
            {t.rejection ? <StatusTag status="rejected" /> : <span>入审</span>}
            <Money value={t.invoice.amount} />
          </span>
        </button>)}
      </div>
      <div>
        <div className="ticket-preview" ref={preview} tabIndex={-1} aria-live="polite">
          <TicketDetail ticket={ticket} detail={detail} />
        </div>
        {report && <section className="rule-list" aria-label="审核证据">
          <div className="ticket-title">
            <b>需批注 {report.review_count} 项 · 提示 {report.notice_count} 项 · 拒收 {rejected.length} 张</b>
            <Tag color="blue">{detail.policy_version}</Tag>
          </div>
          {report.items.map((item, i) => (
            <article key={i} data-rule={item.rule_id} className={item.ticket_ref && item.ticket_ref === ticket.ticket_ref ? "selected-rule" : ""}>
              {item.action === "not_applicable" ? <Tag>不适用</Tag> : <StatusTag status={item.action} />}{" "}
              {item.ticket_ref ? <button className="evidence-link" type="button" onClick={() => locate(item.ticket_ref!)}>
                {item.rule_id} 第 {item.upload_index} 张
              </button> : <b>{item.rule_id} 整单</b>}{" "}
              <RiskValues item={item} requestId={detail.request_id} />
              <div>{item.app_id && item.app_id + " · "}{item.basis}</div>
              {item.action !== "passed" && item.suggestion && <div>{item.suggestion}</div>}
              <button className="evidence-link" type="button" onClick={() => locate(item.clause_ref)}>{item.clause_ref}</button>
            </article>
          ))}
        </section>}
      </div>
    </div>}
    {!report && !detail.policy_version && detail.summary && !tickets.some((t) => t.ticket_ref) &&
      <Alert type="info" showIcon message="旧版单据，仅保留原检查结果" />}
    {refs.size > 0 && <Card size="small" title="政策依据">
      <div ref={clauses}>
        {Array.from(refs).map((id) => {
          const hit = basis.find((b) => b.clause_id === id);
          return <div tabIndex={-1} key={id} data-clause={id}>
            <b>{id}</b>
            {hit && <div>{hit.text}</div>}
            {policy && id === policy.clause_refs.exception && <div>{policy.scope}，每晚上限 <Money value={policy.hotel_daily_limit} />。
              {policy.difference}{policy.exception}
              {policy.basis && <div>提交时制度依据 · {policy.basis}。两级审批门槛 <Money value={Number(policy.similarity_threshold)} />，
                每级催办 {policy.approval_sla_hours ? policy.approval_sla_hours + " 小时" : "关闭"}，
                升级 {policy.approval_escalate_hours ? policy.approval_escalate_hours + " 小时" : "关闭"}。</div>}
            </div>}
            {report?.items.filter((i) => i.clause_ref === id).map((i, n) => <div key={n}>
              {i.ticket_ref && <button className="evidence-link" type="button" onClick={() => locate(i.ticket_ref!)}>回看第 {i.upload_index} 张</button>}
              {" "}提交时依据 · {i.basis}
            </div>)}
          </div>;
        })}
      </div>
    </Card>}
  </div>;
});
