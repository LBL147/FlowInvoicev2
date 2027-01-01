"""共享身份与数据范围。会话授予能力，具体单据按归属、当前指派和实际处理记录判定。"""
import hashlib
import hmac
import secrets
from collections.abc import Callable
from threading import Lock
from time import time
from typing import Protocol

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

from app.adapters.base import StorageProvider, UserProvider, is_todo_for

SESSION_SECONDS = 8 * 60 * 60
ADMIN_ID = "9001"
LOGIN_FAILURE_LIMIT = 5
LOGIN_COOLDOWN = 5 * 60
PASSWORD_HASHER = PasswordHasher()

# 业务：聚合查看与原件查看分别授权。审批、付款还需结合具体单据指派和状态。
ROLE_PERMISSIONS = {
    "admin": {"system.manage"},
    "employee": {"advance.create", "reimburse.submit", "reimburse.resubmit", "requests.own", "originals.read"},
    "reviewer": {"requests.assigned", "review.decide", "originals.read"},
    "leader": {"requests.assigned", "leader.decide", "originals.read", "dashboard.overview"},
    "cashier": {"requests.finance", "payment.confirm", "dashboard.overview", "dashboard.details"},
}


class Principal(Protocol):
    """授权只依赖服务端身份的工号和权限，避免共享层依赖 HTTP 会话模型。"""

    employee_id: str
    permissions: list[str]


def permissions_for_roles(roles: list[str]) -> list[str]:
    """会话和离线历史样本共用角色授权，未知角色不授予动作。"""
    return sorted({permission for role in roles for permission in ROLE_PERMISSIONS.get(role, ())})


def owns_request(user: Principal, state: dict) -> bool:
    """员工读取或关联本人单据，其他角色的读权限不能用于重提。"""
    return "requests.own" in user.permissions and (state.get("invoice_input") or {}).get("employee_id") == user.employee_id


def can_read_finance(user: Principal, state: dict) -> bool:
    """财务明细只含待付和已付，汇总权不能放行单据。"""
    return "requests.finance" in user.permissions and state.get("process_status") in {"approved", "paid"}


def has_valid_advance_link(state: dict) -> bool:
    """汇总和原单都排除申请人与费用组错挂的历史单。"""
    # 业务：历史错挂的申请号和预算可能已写入摘要、检查项和通知，整单隔离，不能继续批准占用。
    advance = state.get("advance_application")
    meta = state.get("invoice_input") or {}
    return not advance or (
        advance.get("employee_id") == meta.get("employee_id")
        and advance.get("direction") == (state.get("business_type") or meta.get("direction"))
    )


def can_read_request(user: Principal, state: dict) -> bool:
    """列表、原单、关联单和助手共用的单据范围，多个角色取并集。"""
    if not has_valid_advance_link(state):
        return False
    if owns_request(user, state) or can_read_finance(user, state):
        return True
    # 业务：仅列入未来审批链或收到知会不算处理过，出纳打款也不是审批。
    if "requests.assigned" not in user.permissions:
        return False
    return is_todo_for(state, user.employee_id) or any(
        record.get("actor") == user.employee_id and record.get("decision") in {"approve", "return", "void"}
        for record in state.get("approval_records") or []
    )


def can_read_original(user: Principal, state: dict) -> bool:
    """原件独立授权，详情披露键和下载字节使用相同条件。"""
    return can_read_request(user, state) and "originals.read" in user.permissions


def allowed_actions(user: Principal, state: dict, users: UserProvider) -> list[str]:
    """对已授权单据计算当前动作。审批认本单快照，出纳认财务角色映射。"""
    status = state.get("process_status")
    actor = user.employee_id
    if status in {"returned", "voided"}:
        if owns_request(user, state) and {"reimburse.submit", "reimburse.resubmit"}.issubset(user.permissions):
            return ["resubmit"]
    elif status == "approved" and "payment.confirm" in user.permissions:
        try:
            if (users.get_approver("财务")["id"] == actor
                    and actor != (state.get("invoice_input") or {}).get("employee_id")
                    and all(node.get("id") != actor for node in state.get("approval_chain") or [])):
                return ["pay"]
        except KeyError:
            return []  # 业务：缺少财务映射时仍可查单，不开放付款。
    elif is_todo_for(state, actor) and actor != (state.get("invoice_input") or {}).get("employee_id"):
        # 业务：即使同一人有多种角色，也必须具有该步骤的权限，旧单同样禁止自批。
        if state["current_step"] == "review" and "review.decide" in user.permissions:
            return ["approve", "return"]
        if state["current_step"] == "leader_decision" and "leader.decide" in user.permissions:
            return ["approve", "void"]
    return []


def can_read_advance(user: Principal, app: dict) -> bool:
    """申请目录只向本人开放，审批单中的提交快照不授予目录权限。"""
    return "requests.own" in user.permissions and app.get("employee_id") == user.employee_id


def _digest_token(token: str) -> str:
    """统一会话查找键，创建、读取和撤销均不向存储层传递原始令牌。"""
    return hashlib.sha256(token.encode()).hexdigest()


class LoginLimited(Exception):
    """登录冷却只向调用方提供剩余秒数。"""

    def __init__(self, retry_after: int):
        self.retry_after = retry_after


class AccessService:
    """管理演示账号和持久会话，供 HTTP 层校验当前身份。"""

    def __init__(self, storage: StorageProvider):
        self.storage = storage
        # 作用：单进程内串行校验同一登录名，限制并行口令验证数量，避免任意输入扩张锁表。
        self._login_locks = [Lock() for _ in range(8)]
        # 作用：未知登录名也执行一次密码验证，降低按耗时探测账号的差异。
        self._dummy_hash = PASSWORD_HASHER.hash(secrets.token_urlsafe(32))

    def seed_demo_accounts(self, roles: dict[str, list[str]], password: str) -> None:
        """显式提供本地初始口令后建号，每人独立生成随机盐。"""
        if not 12 <= len(password) <= 1024:
            raise ValueError("演示初始口令长度应为 12 至 1024 个字符")
        # 作用：先在数据库事务外计算 Argon2id 哈希，避免持锁等待。
        accounts = {emp: (PASSWORD_HASHER.hash(password), codes) for emp, codes in roles.items()}
        self.storage.seed_accounts(accounts)

    def initialize_admin(self, password: str) -> str:
        """仅供独立初始化命令调用，不读取或复用演示口令。"""
        if not 12 <= len(password) <= 1024 or not password.strip():
            self.storage.record_audit(int(time()), "local-cli", "admin.init", ADMIN_ID, "denied", "初始口令格式无效")
            raise ValueError("管理员口令须为 12 至 1024 个字符且不能全为空白")
        return self.storage.initialize_admin(ADMIN_ID, PASSWORD_HASHER.hash(password), int(time()))

    def login(self, username: str, password: str) -> str | None:
        """以登录名摘要隔离失败窗口，未知账号同样限速。"""
        key = hashlib.sha256(username.encode()).hexdigest()
        with self._login_locks[hash(key) % len(self._login_locks)]:
            return self._verify_login(username, password, key)

    def _verify_login(self, username: str, password: str, key: str) -> str | None:
        """冷却期间不再验密，拒绝请求不会延长冷却。"""
        now = int(time())
        account = self.storage.get_account(username)
        target = account["employee_id"] if account else "unknown"
        # 业务：旧日志以 unknown 表示未知用户。失败审计单独标识同名真实员工，不改变登录身份。
        audit_target = "@employee:unknown" if account and target == "unknown" else target
        window = self.storage.get_login_failures(key)
        if window and window["failures"] >= LOGIN_FAILURE_LIMIT and window["blocked_until"] > now:
            self.storage.record_audit(now, "anonymous", "login", audit_target, "limited", "失败次数超限")
            raise LoginLimited(window["blocked_until"] - now)
        try:
            valid = PASSWORD_HASHER.verify(account["password_hash"] if account else self._dummy_hash, password)
        except VerificationError:
            valid = False
        # 业务：禁用账号和口令错误对外表现一致。
        if not valid or not account or not account["enabled"]:
            self.storage.fail_login(key, audit_target, now, now + LOGIN_COOLDOWN)
            return None
        token = secrets.token_urlsafe(32)
        created = self.storage.create_session(
            _digest_token(token), target, now + SESSION_SECONDS, key, now, account["password_hash"],
        )
        return token if created else None

    def get_identity(self, token: str) -> dict | None:
        """每次访问重新核验账号和角色，刷新时恢复同一会话的 CSRF 值。"""
        session = self.storage.get_session(_digest_token(token), int(time()))
        if not session:
            return None
        # 业务：多角色权限合并去重，未知角色不获得任何默认权限。
        session["permissions"] = permissions_for_roles(session["roles"])
        # 作用：以高熵会话令牌为密钥派生独立用途的校验值，无需存储明文或进程级密钥。
        session["csrf_token"] = hmac.digest(token.encode(), b"flowinvoice-csrf", "sha256").hex()
        return session

    def logout(self, token: str) -> None:
        """仅撤销此次登录，其他设备仍可独立退出。"""
        self.storage.revoke_session(_digest_token(token), int(time()))

    def get_visible_request(
        self, user: Principal, request_id: str, *, resolve: Callable[[dict], dict] | None = None,
    ) -> dict | None:
        """取可见原单。无权和不存在都不返回状态，供详情、重提和关联引用复用。"""
        state = self.storage.get_request(request_id)
        # 作用：详情与原件可由调用方提供检查点解析，仍须在共享入口校验可见范围。
        if state and resolve:
            state = resolve(state)
        return state if state and can_read_request(user, state) else None

    def visible_risk_report(self, user: Principal, state: dict, resolve: Callable[[dict], dict]) -> dict | None:
        """按本次查看人的实时权限投影关联证据，不改写提交快照或补算旧单。"""
        report = state.get("risk_report")
        if not report:
            return None
        employee = state["invoice_input"]["employee_id"]
        visible = {state["request_id"]: True}  # 作用：调用方已验证本单。
        items = []
        for item in report["items"]:
            if item["rule_id"] != "R01":
                items.append(item)
                continue
            matches = []
            for match in item["matches"]:
                rid = match["request_id"]
                if rid not in visible:
                    related = self.get_visible_request(user, rid, resolve=resolve)
                    visible[rid] = bool(related and (related.get("invoice_input") or {}).get("employee_id") == employee)
                if visible[rid]:
                    matches.append(match)
            # 业务：隐去不可见单的整组引用，同时隐去累计值，避免反推其金额。
            complete = len(matches) == len(item["matches"])
            items.append({**item, "matches": matches, "observed": item["observed"] if complete else None})
        return {**report, "items": items}

    def check_parent(self, user: Principal, parent_id: str) -> None:
        """重提只接受本人的退回单或作废单，先验归属再说明状态。"""
        parent = self.get_visible_request(user, parent_id)
        if not parent or not owns_request(user, parent):
            raise LookupError("报销单不存在")
        if parent.get("process_status") not in {"returned", "voided"}:
            raise ValueError("仅可关联已退回/已作废的原报销单")

    def can_read_submission(self, user: Principal, row: dict) -> bool:
        """任务属于提交人。无主单时依赖快照，有主单时两边必须一致。"""
        snapshot = row.get("snapshot")
        inputs = snapshot if isinstance(snapshot, list) else [snapshot]
        # 作用：兼容旧字典，拒绝空快照和混入他人工号的批次，不能只看首票。
        if "requests.own" not in user.permissions or not inputs or not all(
            isinstance(item, dict) and item.get("employee_id") == user.employee_id for item in inputs
        ):
            return False
        state = self.storage.get_request(row["request_id"])
        return state is None or owns_request(user, state)

    def visible_traces(self, user: Principal, state: dict) -> tuple[list, list]:
        """按本单收件人裁剪消息和邮件。审批通知角色及邮箱取该单审批链快照。"""
        if not can_read_request(user, state):
            return [], []
        roles = set()
        addresses = set()
        if owns_request(user, state):
            roles.add(f"报销人 {user.employee_id}")
        if can_read_finance(user, state):
            roles.add("财务")
        if "requests.assigned" in user.permissions:
            for node in state.get("approval_chain") or []:
                if node.get("id") != user.employee_id:
                    continue
                if node.get("role"):
                    roles.add(node["role"])
                if node.get("email"):
                    addresses.add(node["email"])
        request_id = state["request_id"]
        # 业务：新留痕还须匹配实际收件人，历史消息仅沿用原单可见范围。
        messages = []
        for message in self.storage.list_messages(request_id):
            recipient = message.pop("recipient", None)
            if message["to_role"] in roles and recipient in (None, user.employee_id):
                messages.append(message)
        emails = [e for e in self.storage.list_emails(request_id) if e["to_address"] in addresses] if addresses else []
        return messages, emails
