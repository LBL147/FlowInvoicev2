// 提交报销页(个人报销通道)—— 上传票据 + 填单(报销方式 + 可选关联事前申请)→ 提交 → 展示 Agent 审核结果
// 业务:员工个人垫付费用统一走本通道,页面不选"业务方向"——本期仅差旅费用组,direction 由后端默认 travel
//       (多费用类型组并存后,由系统按票据归类属后续扩展;现文案不承诺自动归类)。
//       报销方式两种(默认关联事前申请):
//         1) 关联出差申请(默认,差旅场景):出差前已提交出差/事前申请,报销挂到本次出差 → 占用其预算池;
//            不指定申请时,后端仅【唯一命中】的区间才自动挂靠,多份重叠需显式指定(#97)。
//         2) 直接报销:未做事前申请,凭票直接报销,不进预算池——日常大部分报销属于此路,不应被"必须有申请"卡住。
import { InboxOutlined, SendOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Card,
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
import { useEffect, useState } from "react";
import { ApiError, getRequest, getSubmission, listAdvances, retrySubmission, submitReimburse } from "../api/client";
import type { AdvanceApplication, RequestDetail } from "../api/types";
import { Money, remainingAmount } from "../components/Money";
import { RequestDetailPanel } from "../components/RequestDetailPanel";
import { StatusTag } from "../components/StatusTag";
import { useRole } from "../context/RoleContext";

// 异步提交的分步进度展示（#53：提交即 202 受理，后台 worker 处理；动画按耗时推进，终态以轮询结果为准）
const ASYNC_STAGES = ["提交受理", "识别票据", "模拟验真", "合规检查", "生成审批链", "等待人工复核"];

// #A 一单最多票数（与后端 MAX_BATCH_FILES=10 对齐，超限后端 400，前端先拦）
const MAX_FILES = 10;

export function SubmitPage() {
  const { user } = useRole();
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  // #A 多票批：一次上传 1..10 张（同一出差行程的多张票据并入一单审核；单张票=传统单票报销）
  const [files, setFiles] = useState<File[]>([]);
  const [advances, setAdvances] = useState<AdvanceApplication[]>([]);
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

  // 作用：拉当前报销人的事前申请，供"关联出差申请"下拉选择（Active 才有匹配价值）
  useEffect(() => {
    let alive = true;
    listAdvances("active", user.employee_id)
      .then((items) => {
        if (alive) setAdvances(items);
      })
      .catch((e) => {
        if (alive && e instanceof ApiError && e.status === 403) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [user.employee_id]);

  // 作用：异步提交轮询（#53）——202 受理后每秒推进进度动画、每 2s 查一次任务状态；
  //       succeeded → 拉单据详情展示；failed → 给失败原因可重提；超长(240s)提示去列表查
  useEffect(() => {
    if (!asyncId) return;
    let alive = true;
    let sec = 0;
    const timer = setInterval(async () => {
      sec += 1;
      setElapsed(sec);
      if (sec % 2 !== 0) return; // 每秒只推进度，整秒轮询任务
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
          message.success("Agent 已完成审核，单据进入审批");
        } else if (sub.status === "failed") {
          setError(`后台处理失败：${sub.error?.message ?? "未知错误"}，可点下方「重试」重新提交处理`);
          setAsyncId(null);
          setFailedId(asyncId); // 记录失败单号 → 错误条上挂"重试"按钮
        } else if (sec > 240) {
          setError("处理耗时较长，仍在后台执行——可稍后到「我的单据」查看结果");
          setAsyncId(null);
        }
      } catch (e) {
        // 作用：网络抖动可继续查询，无权访问时停止本任务轮询并提示。
        if (alive && e instanceof ApiError && e.status === 403) {
          setError(e.message);
          setAsyncId(null);
        }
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
    if (files.length > MAX_FILES) {
      message.warning(`单次最多提交 ${MAX_FILES} 张发票，实际 ${files.length} 张`);
      return;
    }
    setSubmitting(true);
    setError("");
    setFailedId(null);
    try {
      const chosenMode = values.mode ?? "advance";
      const fd = new FormData();
      // #A 多票批：单票走 "file" 字段（申报金额逐票比对保留）；多票走 "files" 列表（后端按票面申报，
      //       不逐票收集申报额），与后端路由 file XOR files 二选一契约一致
      if (files.length === 1) {
        fd.append("file", files[0]);
      } else {
        for (const f of files) fd.append("files", f);
      }
      // 业务：方向是系统内部路由键（费用类型组），不由用户选择——后端默认 travel（差旅费用组）。
      //       mode 决定本次报销是否关联事前申请：advance（默认）→ 可显式带 app_id，空则由后端唯一命中自动挂靠；
      //       direct（直接报销）→ 不带 app_id，后端跳过事前匹配与预算占用。
      fd.append("mode", chosenMode);
      fd.append("purpose", values.purpose ?? "");
      // 单票才提交申报金额（与票面差异比对出风险标记）；多票按票面申报 → 不传（后端默认 0 = 按票面）
      if (files.length === 1) fd.append("declared_amount", String(values.declared_amount ?? 0));
      if (chosenMode === "advance" && values.app_id) fd.append("app_id", values.app_id);
      const res = await submitReimburse(fd);
      if (!("accepted" in res)) {
        // 同步模式（FLOWINVOICE_ASYNC 未开）：直接拿到完整详情
        setResult(res);
        message.success("已提交，Agent 开始自动审核");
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

  return (
    <div className="page-stack">
      <Card title="差旅报销单" extra={<span className="muted">报销人 · {user.name}</span>}>
        <Form
          form={form}
          layout="vertical"
          onFinish={handleSubmit}
          initialValues={{ declared_amount: 528.5, mode: "advance" }}
        >
          <Form.Item label={`发票文件（${files.length}/${MAX_FILES} 张）`} required>
            <Upload.Dragger
              accept=".txt,.png,.jpg,.jpeg,.bmp,.webp,.pdf,.xml,.ofd"
              multiple
              maxCount={MAX_FILES}
              beforeUpload={() => false}
              onChange={({ fileList }) => {
                // #A 多票批：一次可拖多张；取原始文件（originFileObj: RcFile 是 File 的子类型），
                //       超出上限截断并提示（后端同样限 10，先在前端拦截）
                const picked: File[] = [];
                for (const f of fileList) {
                  if (f.originFileObj) picked.push(f.originFileObj);
                  if (picked.length >= MAX_FILES) break;
                }
                if (fileList.length > MAX_FILES) {
                  message.warning(`单次最多提交 ${MAX_FILES} 张发票，已取前 ${MAX_FILES} 张`);
                }
                setFiles(picked);
              }}
            >
              <p className="ant-upload-drag-icon"><InboxOutlined /></p>
              <p className="ant-upload-text">点击上传或拖入发票文件</p>
              <p className="ant-upload-hint">
                支持 TXT、XML、OFD、PDF 和图片，同一次出差的票据可合并报销。
              </p>
            </Upload.Dragger>
          </Form.Item>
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
                extra="系统会核对申报金额与票面金额"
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
            <Form.Item
              label="关联出差申请（可选）"
              name="app_id"
              extra="不指定时，仅在开票日期匹配唯一有效申请时自动关联。没有事前申请可选择直接报销。"
            >
              <Select
                allowClear
                placeholder="自动匹配（不指定）"
                options={advances
                  .filter((a) => a.direction === "travel") // 本期唯一费用类型组=差旅；多组并存后按组过滤
                  .map((a) => ({
                    value: a.app_id,
                    label: (
                      <span className="advance-option">
                        <span>{a.app_id}</span>
                        <span>{a.start_date} 至 {a.end_date}</span>
                        <span>已占用 <Money value={a.reserved_amount ?? 0} /></span>
                        <span>余额 <Money value={remainingAmount(a)} balance /></span>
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
              description="凭票直接报销，不占用出差预算。"
            />
          )}
          <div className="form-actions">
            <Button type="primary" icon={<SendOutlined />} htmlType="submit" loading={submitting} disabled={!!asyncId}>
              {asyncId ? "后台处理中…" : "提交报销，交给 Agent 审核"}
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

      {result && (
        <Card
          title={
            <span>
              提交结果 <StatusTag status={result.status} />
            </span>
          }
        >
          <RequestDetailPanel detail={result} />
        </Card>
      )}
    </div>
  );
}
