import { useState } from "react";
import { Alert, App, Button, Card, Collapse, Form, Input, InputNumber, Modal, Space, Spin, Tag } from "antd";
import { EditOutlined, ReloadOutlined } from "@ant-design/icons";
import { activatePolicy, getSettings, saveDraft } from "../api/client";
import type { RulePreview, RuleValues, RuleVersion } from "../api/types";
import { Money } from "../components/Money";
import { useRecords } from "../components/useRecords";
import "./settings.css";

const amounts = { approval_threshold: "两级审批门槛", hotel_daily_limit: "每晚住宿上限" };
const hours = { approval_sla_hours: "催办时限", approval_escalate_hours: "升级时限" };
const labels = { ...amounts, ...hours };
const fields = Object.keys(labels) as (keyof typeof labels)[];

function value(key: keyof typeof labels, values: RuleValues) {
  if (key in amounts) return <Money value={Number(values[key])} />;
  return values[key] ? values[key] + " 小时" : "关闭";
}

/** 每次变更同时显示前值和新值，回退确认与发布预览共用。 */
function Preview({ rule, before }: { rule: RulePreview; before?: RuleValues }) {
  const values = rule.values;
  return <div className="rule-preview">
    <div className="rule-values">
      {fields.map(key => <div key={key}>
        <span>{labels[key]}</span>
        <strong>{value(key, values)}</strong>
        {before && Number(before[key]) !== Number(values[key]) &&
          <small>原为 {value(key, before)}</small>}
      </div>)}
    </div>
    <div><b>制度依据</b>　{values.basis}
      {before && before.basis !== values.basis && <div className="muted">原依据 · {before.basis}</div>}
    </div>
    <div className="rule-examples">
      {rule.examples.map(item => <div key={item.amount}>
        <Money value={Number(item.amount)} /> {item.roles.join(" → ")}
      </div>)}
    </div>
  </div>;
}

function VersionInfo({ item }: { item: RuleVersion }) {
  return <Space wrap size={[8, 4]}>
    <Tag color="blue">{item.version}</Tag>
    <span>{item.effective_at} 生效</span>
    <span>{item.actor === "system" ? "系统初始化" : "操作人 " + item.actor}</span>
    {item.restored_from && <Tag color="orange">回退自 {item.restored_from}</Tag>}
  </Space>;
}

/** 只读查看为默认入口。编辑、确认发布和确认回退三个状态互斥。 */
export function SettingsPage() {
  const { data, error, loading, reload } = useRecords(getSettings);
  const { message } = App.useApp();
  const [dialog, setDialog] = useState<"edit" | "publish" | RuleVersion>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [form] = Form.useForm<RuleValues>();
  if (error) return <Alert showIcon type="error" message={error}
    action={<Button onClick={reload}>重试</Button>} />;
  if (loading || !data) return <div className="page-stack"><Spin /></div>;
  const { history, draft } = data;
  const current = history[0];
  const editing = dialog === "edit";
  const restoring = typeof dialog === "object";
  const candidate = restoring ? dialog : draft;
  const action = editing ? "保存并预览" : restoring ? "确认回退" : "确认发布";

  function open(next?: typeof dialog) {
    setFailure("");
    setDialog(next);
  }

  async function commit(values?: RuleValues) {
    setBusy(true);
    setFailure("");
    try {
      if (values) {
        await saveDraft(current.version, draft?.draft_id ?? null, values);
      } else if (restoring) {
        await activatePolicy(current.version, { restore: dialog.version });
      } else if (draft) {
        await activatePolicy(current.version, { draft_id: draft.draft_id });
      }
      message.success(values ? "已保存草稿，请核对预览" : "新版本已生效");
      open();
      reload();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="page-stack settings">
    <Card title="差旅报销制度" extra={<Space>
      <Button aria-label="刷新设置" icon={<ReloadOutlined />} onClick={reload} />
      <Button type="primary" icon={<EditOutlined />} onClick={() => open("edit")}>{draft ? "编辑草稿" : "新建草稿"}</Button>
    </Space>}>
      <VersionInfo item={current} />
      <Preview rule={current} before={history[1]?.values} />
      <div className="muted">入审合计达到门槛时加签总经理，相似报销提示共用此门槛。住宿按统一上限核对，超标须批注。
        催办和升级均从每级挂起时起算。</div>
    </Card>

    {draft && <Card title="草稿预览" extra={<Button type="primary" onClick={() => open("publish")}>发布草稿</Button>}>
      <Tag color="gold">未生效</Tag> 对比 {current.version}
      <Preview rule={draft} before={current.values} />
    </Card>}

    <Card title="版本记录" extra={<span className="muted">北京时间 · 最新在前</span>}>
      <Collapse items={history.map((item, i) => ({
        key: item.version,
        label: <>{i === 0 && <Tag color="success">当前生效</Tag>}<VersionInfo item={item} /></>,
        children: <>
          <Preview rule={item} before={history[i + 1]?.values} />
          {i > 0 && <Button onClick={() => open(item)}>回退到 {item.version}</Button>}
        </>,
      }))} />
    </Card>
    <Card title="服务配置">
      DeepSeek　<Tag>{data.model_configured ? "已配置" : "未配置"}</Tag>
      <p>今日调用 {data.model_usage.calls} / {data.model_usage.limit} 次
        {data.model_usage.tokens !== null && `，已报告 ${data.model_usage.tokens} 个 token`}
        {data.model_usage.unknown_calls > 0 && `，其中 ${data.model_usage.unknown_calls} 次用量未知`}</p>
      <span className="muted">按北京时间零点重置。超时和失败也占用次数，额度用尽后仍可使用规则查询。</span>
    </Card>

    <Modal open={!!dialog} destroyOnClose width={660} confirmLoading={busy}
      title={editing ? "编辑制度草稿" : restoring ? "回退到 " + dialog.version : "发布制度草稿"}
      okText={action} onOk={() => editing ? form.submit() : commit()} onCancel={() => open()}
      cancelButtonProps={{ disabled: busy }} maskClosable={false} closable={!busy} keyboard={!busy}>
      {editing ? <Form form={form} layout="vertical" preserve={false} onFinish={commit}
        initialValues={draft?.values ?? current.values} disabled={busy}>
        <div className="rule-inputs">
          {Object.entries(amounts).map(([key, label]) => <Form.Item key={key} name={key} label={label}
            rules={[{ required: true, message: "请填写金额" }]}>
            <InputNumber stringMode precision={2} prefix="¥" min="0.01" max="9999999999.99" />
          </Form.Item>)}
          {Object.entries(hours).map(([key, label]) => <Form.Item key={key} name={key} label={label}
            rules={[{ required: true, message: "请填写时限" }]}>
            <InputNumber min={0} max={8760} precision={0} suffix="小时" />
          </Form.Item>)}
        </div>
        <Form.Item name="basis" label="制度依据" rules={[{ required: true, whitespace: true, message: "请填写制度名称或条款" }]}>
          <Input maxLength={100} placeholder="填写适用的制度名称或条款" />
        </Form.Item>
        <div className="muted">时限为 0 表示关闭。升级须晚于催办。保存后可预览审批分档，发布前不影响报销。</div>
      </Form> : candidate && <>
        <Preview rule={candidate} before={current.values} />
        <Alert showIcon type="warning" message={"将替代 " + current.version + "，立即对新单生效。在途和历史单保留原版，旧版草稿失效。"} />
      </>}
      {failure && <Alert type="error" showIcon message={failure} role="alert" />}
    </Modal>
  </div>;
}
