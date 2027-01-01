import { InboxOutlined, SendOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Radio,
  Select,
  Spin,
  Steps,
  Upload,
  App as AntApp,
} from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { recognizeUpload, type ReviewFields } from "../api/client";
import { Retry } from "../components/RequestTable";
import { ApiError, getRequest, getSubmission, listAdvances, retrySubmission, submitReimburse } from "../api/client";
import type { PageProps } from "../App";
import { useRecords } from "../components/useRecords";
import type { RequestDetail } from "../api/types";
import { Money, remainingAmount } from "../components/Money";
import { RequestDetailPanel } from "../components/RequestDetailPanel";
import { StatusTag } from "../components/StatusTag";
import { useRole } from "../context/RoleContext";

// 异步提交的分步进度展示（#53：提交即 202 受理，后台 worker 处理；动画按耗时推进，终态以轮询结果为准）
const ASYNC_STAGES = ["提交受理", "识别票据", "模拟验真", "合规检查", "生成审批链", "等待人工复核"];

// #A 一单最多票数（与后端 MAX_BATCH_FILES=10 对齐，超限后端 400，前端先拦）
const MAX_FILES = 10;

type Review = { fields?: ReviewFields; required?: boolean; confirmed?: boolean; error?: string };
const needsPreview = (file: File) => /\.(png|jpe?g|webp|bmp|pdf)$/i.test(file.name);

export function SubmitPage({ target, navigate }: PageProps) {
  const { user, can } = useRole();
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  // #A 多票批：一次上传 1..10 张（同一出差行程的多张票据并入一单审核；单张票=传统单票报销）
  const [files, setFiles] = useState<File[]>([]);
  const [reviews, setReviews] = useState(new Map<File, Review>());
  const started = useRef(new WeakSet<File>());
  const waiting = files.some(file => {
    const review = reviews.get(file);
    return needsPreview(file) && (!review?.fields || (review.required && !review.confirmed));
  });
  useEffect(() => {
    if (files.length > MAX_FILES) return;
    for (const file of files) {
      // 作用：同名重传使用新的 File；已移除文件的迟到响应不更新当前票面。
      if (!needsPreview(file) || started.current.has(file)) continue;
      started.current.add(file);
      const finish = (review: Review) => setReviews(prev =>
        prev.has(file) ? new Map(prev).set(file, review) : prev);
      recognizeUpload(file).then(finish, e => finish({ error: e.message }));
    }
  }, [files]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<RequestDetail | null>(null);
  const [error, setError] = useState("");
  // 异步提交：202 受理后的任务号 + 已耗秒数（进度动画 + 轮询；终态 = 轮询到 succeeded）
  const [asyncId, setAsyncId] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  // 处理失败的任务号（failed 终态）：记录以便展示"重试"按钮，点击后重新投递并恢复轮询
  const [failedId, setFailedId] = useState<string | null>(null);
  // 报销方式：advance=关联出差申请（默认，差旅报销挂到已批事前申请）/ direct=直接报销（未做事前申请）
  const mode = Form.useWatch("mode", form) ?? "advance";

  // 业务：候选只取本人的有效差旅申请，日期是否覆盖全部入审票由服务端核对。
  const load = useCallback(async () => {
    if (mode !== "advance" || result || !user.permissions.includes("requests.own")) return [];
    const rows = await listAdvances("active", user.employee_id);
    return rows.filter((a) => a.direction === "travel");
  }, [mode, result, user]);
  const { data: advances, error: loadError, loading, reload } = useRecords(load);
  const byDate = advances?.slice().sort((a, b) => a.start_date.localeCompare(b.start_date));
  const overlap = byDate?.some((a, i) => i > 0 && a.start_date <= byDate[i - 1].end_date);
  const overLimit = files.length > MAX_FILES;

  // 作用：异步提交轮询（#53）——202 受理后每秒推进进度动画、每 2s 查一次任务状态；
  //       succeeded → 拉单据详情展示；failed → 给失败原因可重提；超长(240s)提示去列表查
  useEffect(() => {
    if (!asyncId) return;
    let alive = true;
    let querying = false;
    let sec = 0;
    const timer = setInterval(async () => {
      sec += 1;
      setElapsed(sec);
      if (sec % 2 !== 0 || querying) return;
      querying = true;
      try {
        const sub = await getSubmission(asyncId);
        if (!alive) return;
        if (sub.status === "succeeded") {
          const detail = await getRequest(asyncId);
          if (!alive) return;
          setResult(detail);
          setError("");
          setAsyncId(null);
          setFailedId(null);
        } else if (sub.status === "failed") {
          setError(`后台处理失败：${sub.error?.message ?? "未知错误"}，可点下方「重试」重新提交处理`);
          setAsyncId(null);
          setFailedId(asyncId); // 记录失败单号 → 错误条上挂"重试"按钮
        } else if (sec > 240) {
          setError("处理耗时较长，仍在后台执行——可稍后到「我的报销」查看结果");
          setAsyncId(null);
        }
      } catch (e) {
        // 作用：网络抖动可继续查询，无权访问时停止本任务轮询并提示。
        if (alive && (sec > 240 || (e instanceof ApiError && [403, 404].includes(e.status)))) {
          setError((e as Error).message);
          setAsyncId(null);
        }
      } finally {
        querying = false;
      }
    }, 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [asyncId]);

  const handleSubmit = async (values: {
    purpose?: string;
    declared_amount?: number;
    mode?: string;
    app_id?: string;
  }) => {
    if (files.length === 0) {
      message.warning("请先上传发票文件");
      return;
    }
    if (waiting || overLimit || submitting || asyncId || failedId) return;
    if (values.mode === "advance" && !advances?.some((a) => a.app_id === values.app_id)) {
      message.warning("请重新选择有效的出差申请");
      return;
    }
    setSubmitting(true);
    setError("");
    setFailedId(null);
    try {
      const chosenMode = values.mode ?? "advance";
      const fd = new FormData();
      if (files.some(needsPreview)) {
        fd.append("ocr_reviews", JSON.stringify(files.map(file => {
          const review = reviews.get(file);
          return review?.confirmed ? review.fields : null;
        })));
      }
      // #A 多票批：单票走 "file" 字段（申报金额逐票比对保留）；多票走 "files" 列表（后端按票面申报，
      //       不逐票收集申报额），与后端路由 file XOR files 二选一契约一致
      if (files.length === 1) {
        fd.append("file", files[0]);
      } else {
        for (const f of files) fd.append("files", f);
      }
      // 业务：重提仅传原单号，重新上传原件并由后端核对归属和状态。
      if (target.parentId) fd.append("parent_request_id", target.parentId);
      fd.append("mode", chosenMode);
      fd.append("purpose", values.purpose ?? "");
      // 单票才提交申报金额（与票面差异比对出风险标记）；多票按票面申报 → 不传（后端默认 0 = 按票面）
      if (files.length === 1 && values.declared_amount != null) fd.append("declared_amount", String(values.declared_amount));
      if (chosenMode === "advance" && values.app_id) fd.append("app_id", values.app_id);
      const res = await submitReimburse(fd);
      if (!("accepted" in res)) {
        // 同步模式（FLOWINVOICE_ASYNC 未开）：直接拿到完整详情
        setResult(res);
        return;
      }
      // 异步模式：202 受理 → 进入进度动画面板，后台 worker 处理，轮询到 succeeded 再展示结果
      setElapsed(0);
      setAsyncId(res.request_id);
      message.success("已受理，Agent 正在后台处理");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  // 失败任务重试：failed → pending（后端重新投递），成功后恢复轮询等 succeeded
  const handleRetry = async () => {
    if (!failedId) return;
    setSubmitting(true);
    setError("");
    try {
      await retrySubmission(failedId);
      setFailedId(null);
      setElapsed(0);
      setAsyncId(failedId); // 回到进度动画 + 轮询；成功则出结果，再失败则回到 failedId 可再重试
      message.success("已重新投递，Agent 正在后台处理");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  // 作用：长表单提交后，键盘与视口同时回到本单处理结果。
  useEffect(() => {
    if (result) {
      window.scrollTo(0, 0);
      document.getElementById("submit-result")?.focus({ preventScroll: true });
    }
  }, [result]);

  // 作用：成功后收起表单，避免重复上传。返回列表时按新单号定位。
  if (result) return (
    <div className="page-stack">
      <Card title={<span id="submit-result" tabIndex={-1}>提交结果 <StatusTag status={result.status} /></span>}
        extra={can("requests.own") && <Button onClick={() => navigate({ key: "mine", requestId: result.request_id })}>查看报销记录</Button>}>
        {result.parent_request_id && <p>原单号 {result.parent_request_id}</p>}
        <RequestDetailPanel detail={result} />
      </Card>
    </div>
  );

  return (
    <div className="page-stack">
      {target.parentId && <Alert type="info" showIcon message={`补正重提 · 原单号 ${target.parentId}`}
        description="请重新上传票据并确认报销方式。提交后生成新单，原单记录保留。"
        action={<Button onClick={() => navigate({ key: "mine", requestId: target.parentId })}>返回原单</Button>} />}
      <Card title="差旅报销单" extra={<span className="muted">报销人 · {user.name}</span>}>
        <Form
          form={form}
          layout="vertical"
          onFinish={handleSubmit}
          disabled={submitting || !!asyncId || !!failedId}
          initialValues={{ mode: "advance", app_id: target.appId }}
        >
          <Form.Item label={`发票文件（${files.length}/${MAX_FILES} 张）`} required>
            <Upload.Dragger
              accept=".txt,.png,.jpg,.jpeg,.bmp,.webp,.pdf,.xml,.ofd"
              multiple
              beforeUpload={() => false}
              onChange={({ fileList }) => {
                // 业务：保留整批供员工自行移除，禁止静默截取前十张送审。
                const next = fileList.flatMap((f) => f.originFileObj ? [f.originFileObj] : []);
                setReviews(prev => new Map(next.map(file => [file, prev.get(file) ?? {}])));
                setFiles(next);
              }}
            >
              <p className="ant-upload-drag-icon"><InboxOutlined /></p>
              <p className="ant-upload-text">点击上传或拖入发票文件</p>
              <p className="ant-upload-hint">
                每单 1～10 张。支持 TXT、XML、OFD、PDF 和图片，同一次出差的票据可合并报销。
              </p>
            </Upload.Dragger>
            {overLimit && <Alert type="error" showIcon message={`单次最多提交 ${MAX_FILES} 张发票，已选 ${files.length} 张，请移除多余文件。`} />}
          </Form.Item>
          {!overLimit && files.map((file, index) => {
            if (!needsPreview(file)) return null;
            const review = reviews.get(file);
            const fields = review?.fields;
            return <Alert key={index} className="ocr-review" showIcon
              type={review?.error ? "error" : !fields ? "info" : review?.required && !review.confirmed ? "warning" : "success"}
              message={`第 ${index + 1} 张 · ${file.name}`}
              description={review?.error ? <span role="alert">{review.error}。请在文件列表移除此票后重新上传。</span>
                : !fields ? <span role="status"><Spin size="small" /> 正在识别票据…</span> : <>
                  <div>{fields.invoice_type} · 票号 {fields.invoice_no} · {fields.date} · ¥{fields.amount}</div>
                  {review?.required && <Checkbox checked={!!review.confirmed}
                    onChange={e => setReviews(new Map(reviews).set(file, { ...review, confirmed: e.target.checked }))}>
                    已对照原件核对第 {index + 1} 张的票号、日期、金额和票种。识别有误请移除后重传。
                  </Checkbox>}
                </>} />;
          })}
          <div className="submit-fields">
            <Form.Item label="报销事由" name="purpose">
              <Input placeholder="如：上海客户拜访往返高铁" />
            </Form.Item>
            {/* 申报金额仅在单票时收集（与票面比对标风险）；多票按票面申报，不逐票填申报额 */}
            {files.length > 1 ? (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
                message="批量报销按票面金额申报"
                description={`本单共 ${files.length} 张票据，无需逐票填写申报金额。`}
              />
            ) : (
              <Form.Item
                label="申报金额（元）"
                name="declared_amount"
                extra="选填，留空按票面金额申报" preserve={false}
              >
                <InputNumber prefix="¥" min={0} precision={2} />
              </Form.Item>
            )}
          </div>
          {/* 报销方式：默认关联出差申请（差旅报销挂到已批事前申请、占预算）；直接报销=未做事前申请，凭票直报 */}
          <Form.Item label="报销方式" name="mode" style={{ marginBottom: mode === "advance" ? 8 : 16 }}>
            <Radio.Group>
              <Radio value="advance">关联出差申请（默认）</Radio>
              <Radio value="direct">直接报销（未做事前申请）</Radio>
            </Radio.Group>
          </Form.Item>
          {mode === "advance" ? (
            <Form.Item label="关联出差申请" name="app_id"
              rules={[{ required: true, message: "请明确选择一份出差申请" }]}
              extra={loadError ? (
                <Retry error={loadError} reload={reload} />
              ) : !loading && !advances?.length ? (
                <Alert type="warning" showIcon message="暂无有效出差申请，请补办申请或选择直接报销。"
                  action={can("advance.create") && <Button onClick={() => navigate({ key: "advance", parentId: target.parentId })}>补办申请</Button>} />
              ) : overlap ? (
                <Alert type="warning" showIcon message="申请日期重叠，请按出差事由和日期手动指定一份申请。" />
              ) : "请选择能覆盖全部开票日期的申请，批准后占用预算。"}>
              <Select
                allowClear
                loading={loading}
                disabled={loading || !!loadError || !advances?.length || submitting || !!asyncId || !!failedId}
                placeholder="请选择出差申请"
                options={advances?.map((a) => ({
                    value: a.app_id,
                    label: (
                      <span className="advance-option">
                        <span>{a.app_id}</span>
                        <span>{a.start_date} 至 {a.end_date}</span>
                        <span>{a.purpose}</span>
                        <span>申请预算 <Money value={a.estimated_amount} /></span>
                        <span>已占用 <Money value={a.reserved_amount ?? 0} /></span>
                        <span>可用余额 <Money value={remainingAmount(a)} balance /></span>
                      </span>
                    ),
                  }))}
                virtual={false}
                notFoundContent="无有效出差申请：可在「事前申请」页创建，或切换上方「直接报销」提交"
              />
            </Form.Item>
          ) : (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message="直接报销"
              description="申请预算不适用，不占用出差预算。"
            />
          )}
          <div className="form-actions">
            <Button type="primary" icon={<SendOutlined />} htmlType="submit" loading={submitting} disabled={!!waiting || overLimit || !!asyncId || !!failedId || (mode === "advance" && !advances?.length)}>
              {asyncId ? "后台处理中…" : target.parentId ? "确认重提并生成新单" : "提交报销，交给 Agent 审核"}
            </Button>
          </div>
        </Form>
        {error && (
          <Alert
            type="error"
            showIcon
            message={error}
            style={{ marginTop: 12 }}
            action={
              failedId ? (
                <Button size="small" type="primary" danger onClick={handleRetry} loading={submitting}>
                  重试
                </Button>
              ) : undefined
            }
          />
        )}
      </Card>

      {/* 异步提交进度（#53）：202 受理后展示分步动画，轮询 succeeded 后切换到结果卡片 */}
      {asyncId && (
        <Card title="正在提交报销（异步后台处理）">
          <Steps
            current={Math.min(ASYNC_STAGES.length - 1, Math.floor(elapsed / 6))}
            items={ASYNC_STAGES.map((title) => ({ title }))}
            size="small"
          />
          <div style={{ marginTop: 12, color: "var(--ant-color-text-secondary)" }}>
            <Spin size="small" style={{ marginRight: 8 }} />
            已受理单号 <b>{asyncId}</b>，Agent 正在后台执行（已耗时 {elapsed} 秒）。识别 → 模拟验真 → 合规
            按序推进，完成后自动展示审核结果，请勿重复提交。
          </div>
        </Card>
      )}
    </div>
  );
}
