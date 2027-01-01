// API 客户端 —— 封装 fetch，统一错误处理（后端 400/403/404 的中文 detail 直接抛给界面）
import type {
  AdvanceApplication,
  AuditFilters,
  AuditList,
  AssistantReply,
  FinanceChat,
  FinanceScope,
  FinanceTurn,
  DashboardDetails,
  DashboardExport,
  DashboardFilters,
  DashboardOverview,
  DashboardQuery,
  EmployeeProfile,
  Organization,
  Inbox,
  Position,
  UserDirectory,
  UserFilters,
  RequestDetail,
  RequestSummary,
  RevokeSessions,
  RevokedSessions,
  SessionInfo,
  Settings,
  RuleValues,
  SubmissionStatus,
} from "./types";

export class ApiError extends Error {
  constructor(public status: number, detail: string) {
    super(detail);
  }
}

// 作用：令牌与取消信号仅在内存中随登录会话存在，旧请求不能影响新用户。
let session: { csrf: string; controller: AbortController; expire: () => void } | null = null;

export function clearSession() {
  session?.controller.abort();
  session = null;
}

export function bindSession(info: SessionInfo, expire: () => void) {
  clearSession();
  session = { csrf: info.csrf_token, controller: new AbortController(), expire };
}

/** 同源业务请求共用凭据、CSRF 与错误处理，保留响应状态供上传区分 200 和 202。 */
async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const active = session;
  const headers = new Headers(init.headers);
  // 业务：登录前没有令牌。FormData 的 multipart boundary 由浏览器生成。
  const method = init.method?.toUpperCase() ?? "GET";
  if (active && !["GET", "HEAD", "OPTIONS"].includes(method)) headers.set("X-CSRF-Token", active.csrf);
  const signal = init.signal ?? active?.controller.signal;
  const resp = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store", headers, signal });
  if (!resp.ok) {
    const body = await resp.json().catch(() => null);
    signal?.throwIfAborted();
    // 作用：错误登录由表单提示，只有当前业务会话的 401 才卸载业务页面。
    if (resp.status === 401) active?.expire();
    const detail = typeof body?.detail === "string" ? body.detail : `请求失败（HTTP ${resp.status}）`;
    throw new ApiError(resp.status, resp.status === 403 ? `操作被拒绝：${detail}` : detail);
  }
  return resp;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await send(path, init)).json();
}

export function getInbox(page: number) {
  return request<Inbox>("/api/messages?page=" + page);
}

const settings = "/api/admin/settings";
export function getSettings() {
  return request<Settings>(settings);
}

export async function saveDraft(base: string, draft_id: string | null, values: RuleValues) {
  await send(settings + "/draft", json("PUT", { base, draft_id, values }));
}

export async function activatePolicy(base: string, change: { draft_id: string } | { restore: string }) {
  const action = "restore" in change ? "/restore" : "/publish";
  await send(settings + action, json("POST", { base, ...change }));
}

export async function markRead(id: string) {
  await send("/api/messages/" + encodeURIComponent(id) + "/read", { method: "POST" });
}

export function getMe(signal: AbortSignal) {
  return request<SessionInfo>("/api/auth/me", { signal });
}

export function login(username: string, password: string) {
  return request<SessionInfo>("/api/auth/login", json("POST", { username, password }));
}

export async function logout() {
  // 作用：注销返回 204 空响应，不尝试解析 JSON。
  await send("/api/auth/logout", { method: "POST" });
}

const users = "/api/admin/users";
export function listAudit(filters: AuditFilters, page: number, size: number) {
  const params = new URLSearchParams({ page: String(page), size: String(size) });
  for (const [key, value] of Object.entries(filters)) if (value?.trim()) params.set(key, value.trim());
  return request<AuditList>("/api/admin/audit?" + params);
}
export function getOrganization() {
  return request<Organization>("/api/admin/organization");
}
export function saveDepartment(name: string, current?: string) {
  return send("/api/admin/departments", json("PUT", { name, current }));
}
export function disableDepartment(name: string) {
  return send("/api/admin/departments/disable", json("POST", { name }));
}
export function setRole(id: string, role: string, grant: boolean) {
  return send(users + "/" + encodeURIComponent(id) + "/roles", json("PUT", { role, grant }));
}
export function assignPosition(role: Position["role"], employee_id: string) {
  return send("/api/admin/assignments", json("PUT", { role, employee_id }));
}

export function listUsers(filters: UserFilters) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value.trim());
  return request<UserDirectory>(users + "?" + params);
}

// 业务：身份变更只返回 204，不在客户端缓存表单或凭据。
export function createUser(employee_id: string, profile: EmployeeProfile, password: string) {
  return send(users, json("POST", { employee_id, ...profile, password }));
}
export function editUser(id: string, profile: EmployeeProfile) {
  return send(users + "/" + encodeURIComponent(id), json("PUT", profile));
}
export function openAccount(id: string, manager: string, password: string) {
  return send(users + "/" + encodeURIComponent(id) + "/account", json("POST", { manager, password }));
}
export function setAccountStatus(id: string, enabled: boolean) {
  return send(users + "/" + encodeURIComponent(id) + "/status", json("PUT", { enabled }));
}
export function resetPassword(id: string, password: string) {
  return send(users + "/" + encodeURIComponent(id) + "/password", json("POST", { password }));
}
export function changePassword(current_password: string, password: string) {
  return send("/api/auth/password", json("POST", { current_password, password }));
}

export function revokeSessions(target: RevokeSessions) {
  return request<RevokedSessions>("/api/admin/sessions/revoke", json("POST", target));
}

export function askAssistant(request_id: string, question: string, intent?: string, online = true) {
  return request<AssistantReply>("/api/assistant/ask", json("POST", { request_id, question, intent, online }));
}

export function getAssistantMode() {
  return request<{ online: boolean }>("/api/assistant/capabilities");
}

export function askFinance(body: { scope: FinanceScope; question: string; request_id?: string; month?: string;
  online: boolean; chat_id?: string; revision?: number }) {
  return request<AssistantReply & { chat_id: string; revision: number; month: string | null; asked_at: string }>(
    "/api/assistant/finance", json("POST", body));
}

export function listFinanceChats() {
  return request<(FinanceChat & { title: string; updated_at: string })[]>("/api/assistant/conversations");
}

export function getFinanceChat(id: string) {
  return request<FinanceChat & { month: string | null; turns: FinanceTurn[] }>("/api/assistant/conversations/" + id);
}

export async function clearFinanceChat(id: string) {
  await send("/api/assistant/conversations/" + id, { method: "DELETE" });
}

/** 两个看板接口共用同源会话与筛选编码，未指定月份时由服务端决定企业当月。 */
function dashboardParams(filters: DashboardFilters | DashboardQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value != null && value !== "") params.set(key, String(value));
  }
  return params.toString();
}

export function getDashboardOverview(filters: DashboardFilters) {
  return request<DashboardOverview>(`/api/dashboard/overview?${dashboardParams(filters)}`);
}

export function getDashboardDetails(query: DashboardQuery) {
  return request<DashboardDetails>(`/api/dashboard/details?${dashboardParams(query)}`);
}

/** 复用同源会话和 CSRF，错误响应走统一提示，成功才交给浏览器下载。 */
export async function exportDashboard(query: DashboardExport) {
  return (await send("/api/dashboard/export", json("POST", query))).blob();
}

function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** 提交报销结果：异步模式=受理凭证(202) / 同步模式=完整详情 */
export type SubmitResult = { accepted: true; request_id: string } | RequestDetail;

export type ReviewFields = { invoice_no: string; date: string; amount: string; invoice_type: string };

export function recognizeUpload(file: File) {
  const body = new FormData();
  body.append("file", file);
  return request<{ fields: ReviewFields; required: boolean }>("/api/reimburse/recognize", { method: "POST", body });
}

/** 提交报销（multipart：发票文件 + 表单）
 *  异步模式（FLOWINVOICE_ASYNC=1）后端返回 202 受理凭证 → 前端用 request_id 轮询任务状态；
 *  同步模式返回完整详情（历史行为）。
 */
export async function submitReimburse(form: FormData): Promise<SubmitResult> {
  const resp = await send("/api/reimburse", { method: "POST", body: form });
  const body = await resp.json();
  if (resp.status === 202) {
    if (!body?.request_id) throw new Error("未取得提交任务编号");
    return { accepted: true, request_id: body.request_id };
  }
  return body as RequestDetail;
}

/** 查询异步提交任务状态（pending/processing/succeeded/failed，202 受理后轮询用） */
export function getSubmission(requestId: string): Promise<SubmissionStatus> {
  return request<SubmissionStatus>(`/api/submissions/${requestId}`);
}

/** 重试失败的异步任务（failed → pending 重新投递；返回新状态，前端继续轮询） */
export function retrySubmission(requestId: string): Promise<SubmissionStatus> {
  return request<SubmissionStatus>(`/api/submissions/${requestId}/retry`, { method: "POST" });
}

/** 异步提交任务列表（报销端"处理失败的任务"用；employeeId 过滤本人、status 可选） */
export function listSubmissions(params: { employeeId?: string; status?: string } = {}): Promise<SubmissionStatus[]> {
  const qs = new URLSearchParams();
  if (params.employeeId) qs.set("employee_id", params.employeeId);
  if (params.status) qs.set("status", params.status);
  const s = qs.toString();
  return request<SubmissionStatus[]>(`/api/submissions${s ? `?${s}` : ""}`);
}

/** 审批决策 */
export function decide(
  requestId: string,
  payload: { action: string; comment: string },
): Promise<RequestDetail> {
  return request<RequestDetail>(`/api/requests/${requestId}/decide`, json("POST", payload));
}

/** 出纳打款（审批通过后确认打款） */
export function pay(
  requestId: string,
  payload: { comment: string },
): Promise<RequestDetail> {
  return request<RequestDetail>(`/api/requests/${requestId}/pay`, json("POST", payload));
}

/** 查询报销单详情 */
/** #93 发票原件取用：拼下载/预览 URL（同源相对路径 → Vite 代理到后端；对象存储权威副本） */
export function originalUrl(requestId: string, objectKey: string): string {
  return `/api/requests/${encodeURIComponent(requestId)}/originals/${encodeURIComponent(objectKey)}`;
}

/** TXT/XML 预览共用会话失效处理，原件内容只按纯文本显示。 */
export async function previewText(url: string) {
  return (await send(url)).text();
}

export function getRequest(requestId: string): Promise<RequestDetail> {
  return request<RequestDetail>(`/api/requests/${requestId}`);
}

/** 报销单列表（可按状态/申报人/待办审批人过滤；#70 数据隔离——报销端看我的、审批端看我的待办） */
export function listRequests(
  status?: string,
  filters?: { employee_id?: string; approver_id?: string },
): Promise<RequestSummary[]> {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (filters?.employee_id) params.set("employee_id", filters.employee_id);
  if (filters?.approver_id) params.set("approver_id", filters.approver_id);
  const qs = params.toString();
  return request<RequestSummary[]>(`/api/requests${qs ? `?${qs}` : ""}`);
}

/** 创建事前申请 */
export function createAdvance(body: {
  direction: string;
  start_date: string;
  end_date: string;
  estimated_amount: number;
  purpose: string;
}): Promise<AdvanceApplication> {
  return request<AdvanceApplication>("/api/advance", json("POST", body));
}

/** 事前申请列表（可按状态/员工过滤；返回含已占用与剩余额度） */
export function listAdvances(status?: string, employeeId?: string): Promise<AdvanceApplication[]> {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (employeeId) params.set("employee_id", employeeId);
  const qs = params.toString();
  return request<AdvanceApplication[]>(`/api/advances${qs ? `?${qs}` : ""}`);
}
