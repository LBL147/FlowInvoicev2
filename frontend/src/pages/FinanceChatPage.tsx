import { Alert, Button, DatePicker, Input, Select, Switch, Tag } from "antd";
import { ArrowRightOutlined, CommentOutlined, DownloadOutlined, SendOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
import { askFinance, getAssistantMode, getRequest, listRequests } from "../api/client";
import type { AssistantReply, RequestDetail } from "../api/types";
import { useRole } from "../context/RoleContext";
import { useRecords } from "../components/useRecords";
import { RequestModal } from "../components/RequestTable";
import type { PageProps } from "../App";
import "./finance-chat.css";

const topics = {
  company: ["生成财务月报", "已付费用中哪类最高？", "有多少单需要批注？"],
  mine: ["我还有多少钱没到账？", "上月已付款多少？", "我的在审单有哪些风险？"],
  todo: ["我有多少待办？", "哪些异常需要核对？"],
  request: ["分析异常原因和补正建议", "入审金额怎么算？", "目前审批到哪一步？", "酒店超了多少？"],
};
type Scope = keyof typeof topics;
type Turn = { question: string; title: string; reply: AssistantReply; id?: string; scope: Scope };

function download(turn: Turn) {
  const r = turn.reply;
  const lines = [turn.title, turn.question, r.as_of, r.mode === "llm" ? "DeepSeek 辅助分析" : "本地规则",
    "", r.answer, "", ...r.facts.map(f => f.label + "　" + f.value), ...r.citations.map(c => c.label + " " + (c.excerpt || "")),
    "", "仅供演示，已付为模拟付款记录。"];
  const url = URL.createObjectURL(new Blob(["\uFEFF", lines.join("\r\n")], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "FlowInvoice-" + turn.scope + "-" + r.as_of.slice(0, 10) + ".txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const loadRequests = () => listRequests();

export function FinanceChatPage({ navigate }: PageProps) {
  const { can } = useRole();
  const options: { value: Scope; label: string }[] = [];
  if (can("dashboard.overview")) options.push({ value: "company", label: "公司汇总" });
  if (can("requests.own")) options.push({ value: "mine", label: "我的报销" });
  if (can("requests.assigned")) options.push({ value: "todo", label: "我的待办" });
  options.push({ value: "request", label: "指定单据" });
  const [scope, setScope] = useState<Scope>(options[0].value);
  const [month, setMonth] = useState(dayjs());
  const [id, setId] = useState<string>();
  const [online, setOnline] = useState<boolean>();
  const mode = useRecords(getAssistantMode);
  const useModel = !!mode.data?.online && online !== false;
  const records = useRecords(loadRequests);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const last = useRef<HTMLDivElement>(null);
  const disabled = busy || (scope === "request" && !id);
  useEffect(() => { if (turns.length) last.current?.scrollIntoView({ block: "nearest" }); }, [turns]);

  async function ask(value: string) {
    const question = value.trim();
    if (disabled || !question) return;
    setBusy(true);
    setError("");
    const requestId = scope === "request" ? id : undefined;
    try {
      const reply = await askFinance({ question, scope, request_id: requestId, online: useModel,
        month: scope === "company" || scope === "mine" ? month.format("YYYY-MM") : undefined });
      const title = options.find(o => o.value === scope)!.label + (requestId ? " · " + requestId : "");
      setTurns(prev => [...prev.slice(-11), { question, title, reply, id: requestId, scope }]);
      setDraft("");
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return <div className="fc">
    <aside className="fc-controls">
      <h2>查询范围</h2>
      <Select aria-label="查询范围" options={options} value={scope} disabled={busy}
        onChange={v => { setScope(v); setError(""); setDraft(""); }} />
      {scope === "request" && <>
        <Select aria-label="报销单号" showSearch optionFilterProp="label" placeholder="选择可查看的报销单"
          loading={records.loading} disabled={busy} value={id} onChange={setId}
          options={records.data?.map(r => ({ value: r.request_id, label: r.request_id + " · ¥" + (r.amount ?? "—") }))} />
        {records.error && <Alert type="warning" message={records.error} />}
        <Button size="small" onClick={records.reload}>刷新单据</Button>
      </>}
      {(scope === "company" || scope === "mine") && <>
        <DatePicker picker="month" allowClear={false} disabled={busy} value={month} onChange={v => v && setMonth(v)} />
        <small>按付款月统计，问句中的月份优先。在审、待付和风险按当前状态查询。</small>
      </>}
      <div className="fc-mode"><strong>DeepSeek 分析</strong>
        <Switch aria-label="DeepSeek 分析" checked={useModel} disabled={busy || !mode.data?.online} onChange={setOnline} />
      </div>
      <small>{mode.error || (useModel ? "仅提交汇总事实和核对建议。网络异常时自动切回规则。" :
        mode.data?.online ? "当前页面只使用本地规则。" : "服务未开启在线模型，使用本地规则。")}</small>
      <Button type="text" disabled={!turns.length || busy} onClick={() => setTurns([])}>清空当前对话</Button>
    </aside>
    <section className="fc-main">
      <div className="fc-log" aria-live="polite">
        {!turns.length && <div className="fc-intro"><CommentOutlined /><h2>想核对哪笔费用？</h2>
          <p>选择查询范围，查看报销进度、核对金额或分析异常。每次提问都会重新读取授权数据。</p></div>}
        {turns.map(({ question, title, reply: r, id: rid, scope: kind }, i) =>
          <div className="fc-turn" key={r.as_of + i}>
            <div className="fc-question">{question}</div>
            <div className="fc-meta"><Tag color={r.mode === "llm" ? "cyan" : "blue"}>{r.mode === "llm" ? "DeepSeek" : "规则回答"}</Tag>
              {title} · {dayjs(r.as_of).format("HH:mm:ss")}</div>
            {r.fallback_reason && <Alert type="warning" message={"已自动切回规则 · " + r.fallback_reason} />}
            <p>{r.answer}</p>
            {!!r.facts.length && <dl>{r.facts.map((f,j) => <div key={j}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>}
            {r.citations.map(c => <div className="fc-source" key={c.ref}>{c.label} {c.excerpt}</div>)}
            <div className="fc-links">
              {rid && <Button type="link" onClick={() => getRequest(rid).then(setDetail).catch(e => setError(e.message))}>查看原单</Button>}
              {kind !== "request" && <Button type="link" onClick={() => navigate({key: kind === "company" ? "dashboard" : kind === "todo" ? "review" : "mine"})}>回查明细</Button>}
              <Button type="text" icon={<DownloadOutlined />} onClick={() => download(turns[i])}>导出报告</Button>
            </div>
          </div>)}
        <div ref={last} />
      </div>
      {error && <Alert type="warning" message={error} />}
      <div className="fc-prompts">{topics[scope].map(q =>
        <Button key={q} disabled={disabled} onClick={() => ask(q)}>{q}<ArrowRightOutlined /></Button>)}</div>
      <form onSubmit={e => {e.preventDefault(); void ask(draft);}}>
        <Input aria-label="财务问题" placeholder={topics[scope][0]} value={draft} disabled={busy} maxLength={240} onChange={e => setDraft(e.target.value)} />
        <Button htmlType="submit" type="primary" icon={<SendOutlined />} loading={busy} disabled={disabled || !draft.trim()}>发送</Button>
      </form>
      <small>仅作查询与分析 · 不执行审批或转账 · 离开页面后清空对话</small>
    </section>
    <RequestModal detail={detail} onClose={() => setDetail(null)} />
  </div>;
}
