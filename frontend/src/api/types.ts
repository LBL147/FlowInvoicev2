// API 类型定义 —— 与后端 app/api/schemas.py 一一对应
// 业务：类型即契约，后端 response_model 改了这里同步改（docs/07 Bug 10）

/** 登录和刷新共用的身份响应。expires_at 是 Unix 秒，csrf_token 供写请求头使用。 */
export interface SessionInfo {
  employee_id: string;
  name: string;
  dept: string | null;
  roles: string[];
  permissions: string[];
  expires_at: number;
  csrf_token: string;
}

export type AccountStatus = "enabled" | "disabled" | "unopened";
export interface EmployeeProfile {
  name: string;
  dept: string;
  email: string | null;
  grade: string | null;
  manager: string | null;
}
interface Candidate { id: string; name: string; dept: string }
export interface Department { name: string; count: number; enabled: boolean }
export interface Position {
  role: "总经理" | "财务";
  current: string | null;
  name: string | null;
  candidates: Candidate[];
}
export interface Organization {
  departments: Department[];
  positions: Position[];
  matrix: { code: string; name: string; permissions: string[] }[];
  permissions: Record<string, string>;
}
export interface ManagedUser extends EmployeeProfile {
  roles: string[];
  id: string;
  manager_name: string | null;
  needs_manager: boolean;
  status: AccountStatus;
}
export interface UserDirectory {
  items: ManagedUser[];
  departments: string[];
  grades: string[];
  managers: Candidate[];
}
export type UserFilters = Partial<Record<"employee_id" | "name" | "dept" | "status", string>>;
export type AuditFilters = Partial<Record<"start" | "end" | "actor" | "target" | "action" | "result", string>>;
export interface AuditEvent {
  time: string | null;
  actor: string | null;
  target: string | null;
  bill: string | null;
  action: string;
  result: string;
  summary: string;
  source: string;
}
export interface AuditList {
  items: AuditEvent[];
  total: number;
  actions: Record<string, string>;
  results: Record<string, string>;
}

export interface RevokeSessions {
  employee_id: string;
}

export interface RevokedSessions {
  revoked: number;
}

/** 流程状态 */
export type ProcessStatus = "in_review" | "returned" | "approved" | "paid" | "voided";

/** 看板月份仅约束已付，金额均为两位小数字符串。 */
export interface DashboardFilters {
  month?: string;
  dept?: string;
  expense_group?: string;
}

export interface DashboardMetrics {
  in_review: string;
  approved: string;
  paid: string;
  needs_comment: number;
}

export type DashboardMetric = keyof DashboardMetrics;
export type ReportFormat = "xlsx" | "pdf";
export interface DashboardExport extends DashboardFilters {
  month: string;
  metric?: DashboardMetric;
  format: ReportFormat;
}
export interface DashboardQuery extends DashboardFilters {
  metric: DashboardMetric;
  page?: number;
  page_size?: number;
}

interface DashboardScope {
  as_of: string;
  scope: string;
  month: string;
  dept: string | null;
  expense_group: string | null;
}

export interface DashboardOverview extends DashboardScope {
  drilldown_metrics: DashboardMetric[];
  metrics: DashboardMetrics;
  trend: { month: string; amount: string }[];
  categories: { invoice_type: string; amount: string }[];
}

export interface DashboardDetails extends DashboardScope {
  metric: DashboardMetric;
  page: number;
  page_size: number;
  total: number;
  total_amount: string;
  items: {
    request_id: string;
    status: ProcessStatus;
    dept: string;
    expense_group: string;
    amount: string;
    payment_time: string | null;
  }[];
}

/** 异步提交任务状态（#53：202 受理后前端轮询用；与后端 schemas.SubmissionStatus 对应） */
export interface SubmissionStatus {
  request_id: string;
  status: "pending" | "processing" | "succeeded" | "failed";
  attempts: number;
  error: { type: string; message: string } | null;
  created_at: string;
  updated_at: string;
}

/** 当前挂起点 */
export type CurrentStep = "review" | "leader_decision" | "done" | "";

/** 审批链节点 */
export interface ApprovalChainNode {
  role: string;
  id: string;
  name: string;
  dept: string;
  email: string;
}

/** 合规检查项 */
export interface ComplianceCheck {
  rule_id?: string;
  ticket_ref?: string;
  upload_index?: number;
  item: string;
  passed: boolean;
  detail: string;
}

/** 制度条款依据（RAG 检索命中） */
export interface PolicyBasisHit {
  clause_id: string;
  source: string;
  text: string;
  score: number;
}

/** 事前申请单 */
export interface AdvanceApplication {
  app_id: string;
  employee_id: string;
  direction: string;
  start_date: string;
  end_date: string;
  valid_until: string;
  estimated_amount: number;
  purpose: string;
  status: string;
  created_at: string;
  /** 已占用合计（approved 报销单按票面累计；列表/匹配时附带） */
  reserved_amount?: number;
  /** 剩余额度 = 预估 - 已占用（可为负=超支；列表附带，详情/匹配结果可自行算） */
  remaining_amount?: number;
}

/** 票面信息 */
export interface InvoiceData {
  invoice_no: string;
  invoice_type: string;
  date: string;
  amount: number;
  title: string;
  risk_flags?: string[];
  seller_name?: string | null;
  seat_class?: string | null;
  line_items?: {
    name: string;
    quantity: number | string | null;
    unit_price: number | string | null;
    amount: number | string | null;
  }[];
}

/** 证据只定位本单内的上传票，不是原件访问凭据。 */
export interface TicketEvidence {
  ticket_ref?: string;
  upload_index?: number;
  file_name?: string;
  source?: string | null;
  method?: string | null;
  field_sources?: Record<string, string>;
  mock_verification?: "passed" | "failed" | "skipped";
  active_invoice_check?: "unique" | "duplicate" | "skipped";
}

export interface RiskItem {
  rule_id: string;
  scope: "ticket" | "request";
  action: "comment_required" | "notice" | "passed" | "not_applicable";
  basis: string;
  clause_ref: string;
  ticket_ref?: string | null;
  upload_index?: number | null;
  observed?: string | null;
  limit?: string | null;
  difference?: string | null;
  suggestion?: string | null;
  line_index?: number | null;
  nights?: number | null;
  estimated?: boolean | null;
  grade?: string | null;
  app_id?: string | null;
  reserved_amount?: string | null;
  current_amount?: string | null;
  face_amount?: string | null;
  ratio?: string | null;
  invoice_date?: string | null;
  matches?: {
    request_id: string;
    amount: string;
    tickets: { ticket_ref: string | null; amount: string }[];
  }[] | null;
}

export interface RuleValues {
  approval_threshold: string;
  hotel_daily_limit: string;
  approval_sla_hours: number;
  approval_escalate_hours: number;
  basis: string;
}

export interface RulePreview {
  values: RuleValues;
  examples: { amount: string; roles: string[] }[];
}

export interface RuleVersion extends RulePreview {
  version: string;
  effective_at: string;
  actor: string;
  restored_from: string | null;
}

export interface Settings {
  model_configured: boolean;
  model_usage: { calls: number; limit: number; tokens: number | null; unknown_calls: number };
  history: RuleVersion[];
  draft: (RulePreview & { draft_id: string }) | null;
}

export interface RiskReport {
  review_count: number;
  notice_count: number;
  items: RiskItem[];
  evidence_refs: string[];
  policy: {
    scope: string;
    difference: string;
    exception: string;
    clause_refs: Record<string, string>;
    hotel_daily_limit: number;
    basis?: string;
    approval_sla_hours?: number;
    approval_escalate_hours?: number;
    grade_max_rail_seat: Record<string, string>;
    rail_seat_classes: string[];
    invoice_reimburse_deadline_days: number;
    amount_diff_threshold: string;
    similarity_threshold?: string;
  };
}

/** #A 批内被接受票（同一报销单内逐票视图：票面 + 验真 + 逐票软闸门结果） */
export interface BatchTicket extends TicketEvidence {
  /** 该票上传 meta（file_name 原始文件名；object_key=对象存储源文件 key，#93 原件取用凭据） */
  invoice_input: {
    employee_id?: string;
    file_name?: string;
    declared_amount?: number;
    /** #93 对象存储取用接线：原件下载/预览端点凭据（服务端已摘除 file_path，只暴露对象 key） */
    object_key?: string;
    [k: string]: unknown;
  };
  invoice_data: InvoiceData;
  verification: { verified: boolean; duplicate: boolean; note: string };
  /** 逐票软闸门（如 酒店单晚限额/席别越级）——请求级结论看顶层 compliance_checks */
  compliance_checks: ComplianceCheck[];
}

/** #A 批内被拒票（不进审批、不入池；category/message/suggestion 即重传依据） */
export interface RejectedTicket extends TicketEvidence {
  rule_id?: string;
  field?: string;
  date?: string | null;
  invoice_no: string;
  invoice_type: string;
  amount: number | null;
  file_name: string;
  category: string;
  message: string;
  suggestion: string;
  /** #93 被拒票也保留上传 meta（object_key 可取原件核对，重传依据不只文字） */
  invoice_input?: { file_name?: string; object_key?: string; [k: string]: unknown };
}

/** 审批记录 */
export interface ApprovalRecord {
  role: string;
  decision: string;
  actor: string;
  comment: string;
  time: string;
}

/** 退回原因 */
export interface ReturnReason {
  category: string;
  message: string;
  suggestion: string;
}

/** 站内消息留痕 */
export interface MessageRecord {
  id: number;
  request_id: string;
  to_role: string;
  content: string;
  created_at: string;
}

/** 提交部门保留历史值。当前会话动作包括 approve / return / void / pay / resubmit，缺失时不授权。 */
interface RequestAccessFields {
  policy_version?: string | null;
  employee_dept_snapshot?: string | null;
  allowed_actions?: string[] | null;
}

/** 报销单详情（提交/审批/查询通用返回） */
export interface RequestDetail extends RequestAccessFields {
  risk_report?: RiskReport | null;
  request_id: string;
  parent_request_id?: string | null;
  original_key?: string | null;
  status: ProcessStatus;
  current_step: CurrentStep;
  business_type: string;
  summary: string;
  invoice_data: InvoiceData | null;
  /** #A 多票批：被接受并入审的票列表（单票请求=长度 1；老数据（无 tickets）为 null → 回退单票视图） */
  tickets?: BatchTicket[] | null;
  /** #A 多票批：被拒票列表（不进审批，供报销人按票重传/核对原因） */
  rejected?: RejectedTicket[] | null;
  /** #A 多票批：Σ 被接受票面金额（审批链档位/预算占用/通知金额口径；单票=票面金额） */
  total_amount?: number | null;
  verification: { verified: boolean; duplicate: boolean; note: string } | null;
  advance_application: AdvanceApplication | null;
  compliance_checks: ComplianceCheck[] | null;
  policy_basis?: PolicyBasisHit[];
  approval_chain: ApprovalChainNode[] | null;
  return_reason: ReturnReason | null;
  approval_records: ApprovalRecord[] | null;
  decision: { action: string; comment: string; actor: string } | null;
  /** 打款记录（出纳确认打款后产生）：{ actor: 出纳工号, comment: 备注, time } */
  payment: { actor: string; comment: string; time: string } | null;
  paused: boolean;
  messages: MessageRecord[];
  emails: { id: number; request_id: string; to_address: string; subject: string; body: string; created_at: string }[];
}

/** 报销单列表项 */
export interface RequestSummary extends RequestAccessFields {
  review_count?: number | null;
  notice_count?: number | null;
  rejected_count?: number | null;
  request_id: string;
  status: ProcessStatus;
  current_step: CurrentStep;
  business_type: string;
  amount: number | null;
  employee_id: string;
  created_at: string;
  updated_at: string;
}

export type FinanceScope = "company" | "mine" | "todo" | "request";

export interface FinanceChat {
  chat_id: string;
  scope: FinanceScope;
  request_id: string | null;
  revision: number;
}

export interface FinanceTurn {
  question: string;
  asked_at: string;
  reply: AssistantReply;
}

export interface AssistantReply {
  answer: string;
  mode: "rules" | "llm";
  facts: { field: string; label: string; value: string }[];
  citations: { kind: "ticket" | "clause" | "detail"; ref: string; label: string; excerpt?: string }[];
  as_of: string;
  fallback_reason?: string;
}

export interface InboxItem {
  message_id: string;
  request_id: string;
  title: string;
  created_at: string;
  read_at: number | null;
  can_open: boolean;
}

export interface Inbox {
  total: number;
  unread: number;
  items: InboxItem[];
}
