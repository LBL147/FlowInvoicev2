import { useEffect, useRef, useState } from "react";
import { Alert, Button, Drawer, Input, Switch, Tag } from "antd";
import { CommentOutlined, ArrowRightOutlined } from "@ant-design/icons";
import { ApiError, askAssistant, getAssistantMode } from "../api/client";
import { useRecords } from "./useRecords";
import type { AssistantReply } from "../api/types";

const shortcuts = [
  ["explain_amount", "为什么只报了这些钱？"],
  ["hotel", "酒店超了多少，依据是什么？"],
  ["progress", "现在轮到谁，为什么还没到账？"],
];

/** 每个单号和流程节点独立挂载。关闭抽屉可继续审批，卸载时忽略迟到结果。 */
export function AssistantDrawer({ id, total, locate }: {
  id: string; total?: number | null; locate: (ref: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const mode = useRecords(getAssistantMode);
  const [online, setOnline] = useState(true);
  const [draft, setDraft] = useState("");
  const [question, setQuestion] = useState("");
  const [reply, setReply] = useState<AssistantReply>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const target = useRef("");
  const entry = useRef<HTMLButtonElement>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function ask(value: string, intent?: string) {
    if (!value.trim() || loading) return;
    setLoading(true);
    setError("");
    setReply(undefined);
    setDraft("");
    setQuestion(value.trim());
    try {
      const result = await askAssistant(id, value.trim(), intent, online && !!mode.data?.online);
      if (active.current) setReply(result);
    } catch (e) {
      if (active.current) setError(e instanceof ApiError && e.status === 404
        ? "单据不存在或当前账号无权查看" : (e as Error).message);
    } finally {
      if (active.current) setLoading(false);
    }
  }

  function afterOpenChange(visible: boolean) {
    // 作用：等遮罩和焦点锁释放后定位，失效时留在本单提示。
    if (visible || !target.current || !active.current) return;
    const ref = target.current;
    target.current = "";
    // rc-drawer 在回调返回后还会聚焦触发按钮，下一帧再把焦点交给证据。
    requestAnimationFrame(() => {
      if (active.current && !locate(ref)) {
        setError("引用已失效，请刷新单据后再试");
        setOpen(true);
      }
    });
  }

  return <>
    <div className="assistant-entry">
      <Button ref={entry} icon={<CommentOutlined />} onClick={() => setOpen(true)}>单据助手</Button>
      <span className="muted">{loading ? "正在查询，可继续操作" : "查金额、制度依据和审批进度"}</span>
    </div>
    <Drawer title="单据助手" width={460} open={open} onClose={() => {
      // 作用：普通关闭还焦入口，引用跳转仍等遮罩消失后聚焦具体依据。
      setOpen(false);
      entry.current?.focus();
    }}
      afterOpenChange={afterOpenChange} rootClassName="assistant-drawer"
      footer={<form className="assistant-form" onSubmit={e => { e.preventDefault(); void ask(draft); }}>
        <Input aria-label="询问本单" placeholder="例如，为什么需要终审？" maxLength={240}
          value={draft} onChange={e => setDraft(e.target.value)} />
        <Button type="primary" htmlType="submit" disabled={!draft.trim()} loading={loading}>提问</Button>
      </form>}>
      <div className="assistant-content">
        {mode.data?.online && <div>DeepSeek 分析 <Switch aria-label="本单 DeepSeek 分析"
          checked={online} disabled={loading} onChange={setOnline} /></div>}
        <strong>{id}</strong>
        <div className="assistant-questions">
          {shortcuts.map(([intent, label]) => {
            const prompt = intent === "explain_amount" && total != null
              ? "为什么只报了 " + total.toLocaleString("zh-CN") + " 元？" : label;
            return <Button key={intent} disabled={loading} data-intent={intent}
              onClick={() => ask(prompt, intent)}>{prompt}<ArrowRightOutlined /></Button>;
          })}
        </div>
        <div aria-live="polite" className="assistant-response">
          {error && <Alert type="warning" message={error} showIcon />}
          {loading && <span>正在核对本单，可关闭助手继续操作…</span>}
          {reply && <>
            <div><Tag color={reply.mode === "llm" ? "cyan" : "blue"}>{reply.mode === "llm" ? "在线模型" : "规则回答"}</Tag>
              <time className="muted" dateTime={reply.as_of}>查询于 {new Date(reply.as_of).toLocaleString("zh-CN")}</time>
            </div>
            {reply.fallback_reason && <Alert showIcon type="warning" message={"已切换为规则回答 · " + reply.fallback_reason} />}
            <strong>{question}</strong>
            <div className="assistant-answer">{reply.answer}</div>
            {!!reply.facts.length && <dl>{reply.facts.map((f, i) =>
              <div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>}
            {!!reply.citations.length && <section><strong>回查依据</strong>
              {reply.citations.map(c => <div key={c.ref}>
                <button type="button" className="evidence-link" data-ref={c.ref}
                  onClick={() => { target.current = c.ref; setOpen(false); }}>{c.label} ↗</button>
                {c.excerpt && <div className="muted">{c.excerpt}</div>}
              </div>)}
            </section>}
          </>}
        </div>
      </div>
    </Drawer>
  </>;
}
