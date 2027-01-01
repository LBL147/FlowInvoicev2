import { Alert, Button, DatePicker, Input, Popconfirm, Select, Switch, Tag } from "antd";
import { ArrowRightOutlined, CommentOutlined, DownloadOutlined, PlusOutlined, SendOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
import { ApiError, askFinance, clearFinanceChat, getAssistantMode, getFinanceChat, getRequest,
  listFinanceChats, listRequests } from "../api/client";
import type { FinanceScope as Scope, FinanceTurn, RequestDetail } from "../api/types";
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
const labels = { company: "公司汇总", mine: "我的报销", todo: "我的待办", request: "指定单据" };

function download(turn: FinanceTurn, title: string, scope: Scope) {
  const r = turn.reply;
  const lines = [title, turn.question, r.as_of, r.mode === "llm" ? "DeepSeek 辅助分析" : "本地规则",
    "", r.answer, "", ...r.facts.map(f => f.label + "　" + f.value), ...r.citations.map(c => c.label + " " + (c.excerpt || "")),
    "", "仅供演示，已付为模拟付款记录。"];
  const url = URL.createObjectURL(new Blob(["\uFEFF", lines.join("\r\n")], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "FlowInvoice-" + scope + "-" + r.as_of.slice(0, 10) + ".txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const loadRequests = () => listRequests();

export function FinanceChatPage({ navigate }: PageProps) {
  const { can } = useRole();
  const options: { value: Scope; label: string }[] = [];
  if (can("dashboard.overview")) options.push({ value: "company", label: labels.company });
  if (can("requests.own")) options.push({ value: "mine", label: labels.mine });
  if (can("requests.assigned")) options.push({ value: "todo", label: labels.todo });
  options.push({ value: "request", label: labels.request });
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
  const history = useRecords(listFinanceChats);
  const [chat, setChat] = useState<{ chat_id: string; revision: number; turns: FinanceTurn[] }>();
  const turns = chat?.turns ?? [];
  const title = labels[scope] + (id ? " · " + id : "");
  const last = useRef<HTMLDivElement>(null);
  const disabled = busy || (scope === "request" && !id);
  useEffect(() => { if (chat) last.current?.scrollIntoView({ block: "nearest" }); }, [chat]);

  // 切换范围和单据时同时丢弃草稿、详情与上下文，原会话仍可从历史进入。
  function reset(next: Scope, requestId?: string) {
    setScope(next);
    setId(requestId);
    setMonth(dayjs());
    setChat(undefined);
    setDetail(null);
    setDraft("");
    setError("");
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
        reset(options[0].value);
        history.reload();
        records.reload();
      }
      setError((e as Error).message);
    } finally { setBusy(false); }
  }

  function openChat(chatId: string) {
    reset(scope);
    void run(async () => {
      const saved = await getFinanceChat(chatId);
      setScope(saved.scope);
      setId(saved.request_id ?? undefined);
      if (saved.month) setMonth(dayjs(saved.month));
      setChat(saved);
    });
  }

  async function ask(value: string) {
    const question = value.trim();
    if (disabled || !question) return;
    await run(async () => {
      const reply = await askFinance({ question, scope, request_id: id, online: useModel,
        chat_id: chat?.chat_id, revision: chat?.revision,
        month: scope === "company" || scope === "mine" ? month.format("YYYY-MM") : undefined });
      if (reply.month) setMonth(dayjs(reply.month));
      setChat({ chat_id: reply.chat_id, revision: reply.revision,
        turns: [...turns.slice(-11), { question, asked_at: reply.asked_at, reply }] });
      setDraft("");
      history.reload();
    });
  }

  return <div className="fc">
    <aside className="fc-controls">
      <Button icon={<PlusOutlined />} disabled={busy} onClick={() => reset(scope)}>新对话</Button>
      <Select aria-label="历史会话" placeholder="历史会话" disabled={busy} loading={history.loading}
        notFoundContent="暂无历史会话" onChange={openChat}
        virtual={false} optionRender={({ data }) => <div className="fc-history">
          <strong>{data.label}</strong><small>{data.description}</small>
        </div>}
        value={history.data?.find(h => h.chat_id === chat?.chat_id)?.chat_id}
        options={history.data?.map(h => ({ value: h.chat_id,
          label: h.title, description: (h.request_id || labels[h.scope]) + " · " + dayjs(h.updated_at).format("MM-DD HH:mm") }))} />
      {history.error && <Alert type="warning" message={history.error}
        action={<Button size="small" onClick={history.reload}>重试</Button>} />}
      <h2>查询范围</h2>
      <Select aria-label="查询范围" options={options} value={scope} disabled={busy}
        onChange={v => reset(v)} />
      {scope === "request" && <>
        <Select aria-label="报销单号" showSearch optionFilterProp="label" placeholder="选择可查看的报销单"
          loading={records.loading} disabled={busy} value={id} onChange={v => reset(scope, v)}
          options={records.data?.map(r => ({ value: r.request_id, label: r.request_id + " · ¥" + (r.amount ?? "—") }))} />
        {records.error && <Alert type="warning" message={records.error} />}
        <Button size="small" onClick={records.reload}>刷新单据</Button>
      </>}
      {(scope === "company" || scope === "mine") && <>
        <DatePicker aria-label="付款月份" picker="month" allowClear={false} disabled={busy} value={month} onChange={v => v && setMonth(v)} />
        <small>按付款月统计，问句中的月份优先。在审、待付和风险按当前状态查询。</small>
      </>}
      <div className="fc-mode"><strong>DeepSeek 分析</strong>
        <Switch aria-label="DeepSeek 分析" checked={useModel} disabled={busy || !mode.data?.online} onChange={setOnline} />
      </div>
      <small>{mode.error || (useModel ? "仅提交汇总事实和核对建议。网络异常时自动切回规则。" :
        mode.data?.online ? "当前页面只使用本地规则。" : "服务未开启在线模型，使用本地规则。")}</small>
      <Popconfirm title="清空当前对话？" description="此对话将从历史中移除，无法恢复。" okText="清空" cancelText="取消"
        disabled={!chat || busy} onConfirm={() => chat && run(async () => {
          await clearFinanceChat(chat.chat_id);
          reset(scope);
          history.reload();
        })}>
        <Button type="text" danger disabled={!chat || busy}>清空当前对话</Button>
      </Popconfirm>
    </aside>
    <section className="fc-main">
      <div className="fc-log" aria-live="polite">
        {!turns.length && <div className="fc-intro"><CommentOutlined /><h2>想核对哪笔费用？</h2>
          <p>{scope === "company" || scope === "mine"
            ? "先问「本月已付多少」，再问「那上月呢」「差多少」。也可以打开历史会话继续提问。"
            : "选择查询范围，查看报销进度、核对金额或分析异常。每次提问都会重新读取授权数据。"}</p></div>}
        {turns.map(({ question, asked_at, reply: r }, i) =>
          <div className="fc-turn" key={asked_at}>
            <div className="fc-question">{question}</div>
            <div className="fc-meta"><Tag color={r.mode === "llm" ? "cyan" : "blue"}>{r.mode === "llm" ? "DeepSeek" : "规则回答"}</Tag>
              {title} · {dayjs(asked_at).format("MM-DD HH:mm")} 提问 · {dayjs(r.as_of).format("HH:mm:ss")} 查询</div>
            {r.fallback_reason && <Alert type="warning" message={"已自动切回规则 · " + r.fallback_reason} />}
            <p>{r.answer}</p>
            {!!r.facts.length && <dl>{r.facts.map((f,j) => <div key={j}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>}
            {r.citations.map(c => <div className="fc-source" key={c.ref}>{c.label} {c.excerpt}</div>)}
            <div className="fc-links">
              {id && <Button disabled={busy} type="link" onClick={() => run(async () => setDetail(await getRequest(id)))}>查看原单</Button>}
              {scope !== "request" && <Button type="link" onClick={() => navigate({key: scope === "company" ? "dashboard" : scope === "todo" ? "review" : "mine"})}>回查明细</Button>}
              <Button type="text" disabled={busy} icon={<DownloadOutlined />} onClick={() => chat && run(async () => {
                await getFinanceChat(chat.chat_id);
                download(turns[i], title, scope);
              })}>导出报告</Button>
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
      <small>只读查询，不执行审批或转账。每个对话保留最近 12 轮问题，回看时按当前权限用规则重新查账。</small>
    </section>
    <RequestModal detail={detail} onClose={() => setDetail(null)} />
  </div>;
}
