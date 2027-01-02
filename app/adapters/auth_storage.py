"""两种关系库存储共用的组织和身份读写，事务与占位符由各驱动适配。"""
import json
from datetime import datetime, timezone
from abc import abstractmethod
from contextlib import contextmanager
from time import time
from uuid import uuid4

from app.adapters.audit_query import query_events
from app.adapters.base import StorageProvider

# 作用：员工建表后追加身份表。两库均用 UTC 秒，避免本地时区和字符串比较差异。
AUTH_SCHEMA = """
CREATE TABLE IF NOT EXISTS model_usage (
    call_id TEXT PRIMARY KEY,
    started_at BIGINT NOT NULL,
    channel TEXT NOT NULL,
    run_id TEXT, round_no INTEGER, mode TEXT,
    outcome TEXT NOT NULL,
    elapsed_ms BIGINT,
    prompt_tokens BIGINT, completion_tokens BIGINT, total_tokens BIGINT
);
CREATE INDEX IF NOT EXISTS usage_started ON model_usage(started_at);
CREATE TABLE IF NOT EXISTS travel_versions (
    revision INTEGER PRIMARY KEY,
    version TEXT NOT NULL UNIQUE,
    effective_at BIGINT NOT NULL,
    actor TEXT NOT NULL,
    restored_from TEXT REFERENCES travel_versions(version),
    policy TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS travel_drafts (
    actor TEXT PRIMARY KEY,
    base TEXT NOT NULL REFERENCES travel_versions(version),
    draft_id TEXT NOT NULL,
    policy TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS departments (
    name TEXT PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO departments (name)
    SELECT DISTINCT dept FROM employees WHERE dept IS NOT NULL AND TRIM(dept) <> ''
    ON CONFLICT(name) DO NOTHING;
CREATE TABLE IF NOT EXISTS auth_accounts (
    employee_id   TEXT PRIMARY KEY REFERENCES employees(id),
    login_name    TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    enabled       BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at    BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_roles (
    employee_id TEXT NOT NULL REFERENCES auth_accounts(employee_id),
    role_code   TEXT NOT NULL,
    PRIMARY KEY (employee_id, role_code)
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    token_digest TEXT PRIMARY KEY,
    employee_id  TEXT NOT NULL REFERENCES auth_accounts(employee_id),
    expires_at   BIGINT NOT NULL,
    revoked_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_employee ON auth_sessions(employee_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
CREATE TABLE IF NOT EXISTS inbox (
    message_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    event TEXT NOT NULL,
    permission TEXT NOT NULL,
    title TEXT NOT NULL,
    trace_id BIGINT UNIQUE REFERENCES messages(id),
    read_at BIGINT,
    UNIQUE (recipient, request_id, event)
);
CREATE INDEX IF NOT EXISTS idx_inbox_owner ON inbox (recipient, permission, trace_id);
CREATE TABLE IF NOT EXISTS finance_chats (
    owner_id TEXT NOT NULL REFERENCES auth_accounts(employee_id),
    chat_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    request_id TEXT,
    title TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL,
    turns_json TEXT NOT NULL,
    PRIMARY KEY (owner_id, chat_id)
);
CREATE TABLE IF NOT EXISTS login_failures (
    login_key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    blocked_until BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_audit (
    event_id TEXT PRIMARY KEY,
    occurred_at BIGINT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL,
    summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_time ON auth_audit (occurred_at, event_id);
CREATE INDEX IF NOT EXISTS idx_approval_audit ON approval_records (request_id, decision);
"""


def _audit(execute, now, actor, action, target, result, summary):
    """复用调用方事务，写入失败时一并回滚本次身份变更。"""
    execute(
        """INSERT INTO auth_audit (event_id, occurred_at, actor, action, target, result, summary)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (uuid4().hex, now, actor, action, target, result, summary),
    )


def _revoke_all(execute, employee_id, now):
    """只改仍有效的会话，审计由所属操作统一写一次。"""
    return execute(
        """UPDATE auth_sessions SET revoked_at = ?
           WHERE employee_id = ? AND revoked_at IS NULL AND expires_at > ?""",
        (now, employee_id, now),
    ).rowcount


class UserTransaction:
    """在同一连接内读取组织约束、保存人员变更及审计。"""

    def __init__(self, execute):
        self._execute = execute

    def directory(self) -> dict[str, dict]:
        """以档案为主表，保留无账号及无角色人员，不读取口令。"""
        rows = self._execute(
            """SELECT e.id, e.name, e.dept, e.manager, e.grade, e.email, a.login_name, a.enabled, r.role_code
               FROM employees e LEFT JOIN auth_accounts a ON a.employee_id = e.id
               LEFT JOIN account_roles r ON r.employee_id = a.employee_id ORDER BY e.id"""
        )
        users = {}
        for row in rows:
            entry = dict(row)
            role = entry.pop("role_code")
            user = users.setdefault(row["id"], {**entry, "roles": []})
            if role:
                user["roles"].append(role)
        return users

    def travel_history(self) -> list[dict]:
        """按提交顺序读版本，同秒生效也能区分先后。"""
        return [dict(row) for row in self._execute("SELECT * FROM travel_versions ORDER BY revision DESC").fetchall()]

    def travel_version(self, version: str | None = None) -> dict | None:
        """未指定版本时仅取最新一条，历史解释按版本精确取回。"""
        if version is None:
            row = self._execute("SELECT * FROM travel_versions ORDER BY revision DESC LIMIT 1").fetchone()
        else:
            row = self._execute("SELECT * FROM travel_versions WHERE version=?", (version,)).fetchone()
        return dict(row) if row else None

    def initial_version(self) -> str | None:
        """兼容无版本标识的存量催办和排队任务。"""
        row = self._execute("SELECT version FROM travel_versions WHERE revision=1").fetchone()
        return row["version"] if row else None

    def append_policy(self, revision: int, policy: dict, now: int, actor: str, restored_from=None):
        """追加完整制度快照，历史版本不执行更新。"""
        self._execute(
            "INSERT INTO travel_versions (revision,version,effective_at,actor,restored_from,policy) VALUES (?,?,?,?,?,?)",
            (revision, policy["policy_version"], now, actor, restored_from, json.dumps(policy, ensure_ascii=False)),
        )

    def travel_draft(self, actor: str, base: str) -> dict | None:
        """旧基线草稿不可用于发布。"""
        row = self._execute("SELECT draft_id,policy FROM travel_drafts WHERE actor=? AND base=?", (actor, base)).fetchone()
        return dict(row) if row else None

    def save_draft(self, actor: str, base: str, policy: dict):
        """每次保存替换本人草稿标识，避免误发另一窗口刚改过的内容。"""
        self._execute(
            """INSERT INTO travel_drafts (actor,base,draft_id,policy) VALUES (?,?,?,?)
               ON CONFLICT(actor) DO UPDATE SET base=excluded.base,draft_id=excluded.draft_id,policy=excluded.policy""",
            (actor, base, uuid4().hex, json.dumps(policy, ensure_ascii=False)),
        )

    def pending(self):
        """仅在人员变更时检查未结业务，兼容 SQLite 文本和 PostgreSQL JSONB。"""
        rows = self._execute("SELECT status, state_json FROM requests WHERE status IN ('in_review','approved')")
        for row in rows:
            state = row["state_json"]
            yield row["status"], json.loads(state) if isinstance(state, str) else state

    def approver(self, role: str) -> str | None:
        """在当前事务内读取实时付款岗位。"""
        row = self._execute("SELECT employee_id FROM approver_roles WHERE role = ?", (role,)).fetchone()
        return row["employee_id"] if row else None

    def departments(self) -> dict[str, bool]:
        """空部门及停用部门独立于员工目录保存。"""
        return {r["name"]: bool(r["enabled"]) for r in self._execute(
            "SELECT name, enabled FROM departments ORDER BY name")}

    def save_department(self, current: str | None, name: str | None):
        """改名只同步当前档案，保留业务表中的历史部门快照。"""
        if current is None:
            self._execute("INSERT INTO departments (name) VALUES (?)", (name,))
        elif name is None:
            self._execute("UPDATE departments SET enabled=FALSE WHERE name=?", (current,))
        else:
            self._execute("UPDATE departments SET name=? WHERE name=?", (name, current))
            self._execute("UPDATE employees SET dept=? WHERE dept=?", (name, current))

    def change_role(self, target: str, role: str, grant: bool):
        """仅修改指定的角色关系，会话联查即时生效。"""
        sql = ("INSERT INTO account_roles (employee_id, role_code) VALUES (?, ?)" if grant else
               "DELETE FROM account_roles WHERE employee_id=? AND role_code=?")
        self._execute(sql, (target, role))

    def set_approver(self, role: str, employee_id: str | None) -> None:
        """保存或撤销岗位指派，不授予账号权限。"""
        if employee_id is None:
            self._execute("DELETE FROM approver_roles WHERE role = ?", (role,))
            return
        # 作用：两库的岗位表均无外键，直接按现有档案指派，避免悬空工号。
        assigned = self._execute(
            """INSERT INTO approver_roles (role, employee_id)
               SELECT ?, id FROM employees WHERE id = ?
               ON CONFLICT(role) DO UPDATE SET employee_id=excluded.employee_id""",
            (role, employee_id),
        )
        if not assigned.rowcount:
            raise KeyError(f"员工不存在: {employee_id}")

    def save_profile(self, employee_id: str, profile: dict, *, create: bool = False):
        """工号只用于新建或定位，更新时保留所有业务外键。"""
        sql = ("INSERT INTO employees (name, dept, manager, email, grade, id) VALUES (?, ?, ?, ?, ?, ?)"
               if create else "UPDATE employees SET name=?, dept=?, manager=?, email=?, grade=? WHERE id=?")
        updated = self._execute(sql, (profile["name"], profile["dept"], profile["manager"],
                                     profile["email"], profile["grade"], employee_id))
        if not updated.rowcount:
            raise KeyError(f"员工不存在: {employee_id}")

    def open_account(self, employee_id: str, password_hash: str, role: str, now: int):
        """登录名沿用工号，初始角色由服务端指定。"""
        self._execute(
            "INSERT INTO auth_accounts (employee_id, login_name, password_hash, updated_at) VALUES (?, ?, ?, ?)",
            (employee_id, employee_id, password_hash, now),
        )
        self._execute("INSERT INTO account_roles VALUES (?, ?)", (employee_id, role))

    def password_hash(self, employee_id: str) -> str | None:
        """改密按会话工号查询，不假定历史登录名与工号相等。"""
        row = self._execute("SELECT password_hash FROM auth_accounts WHERE employee_id=? AND enabled",
                            (employee_id,)).fetchone()
        return row["password_hash"] if row else None

    def replace_password(self, employee_id: str, password_hash: str, now: int):
        """密码更新与所有设备下线原子提交。"""
        self._execute("UPDATE auth_accounts SET password_hash=?, updated_at=? WHERE employee_id=?",
                      (password_hash, now, employee_id))
        _revoke_all(self._execute, employee_id, now)

    def set_enabled(self, employee_id: str, enabled: bool, now: int):
        """启用只改账号状态，不清除过去的撤销标记。"""
        self._execute("UPDATE auth_accounts SET enabled=?, updated_at=? WHERE employee_id=?",
                      (enabled, now, employee_id))
        _revoke_all(self._execute, employee_id, now)

    def audit(self, now: int, actor: str, action: str, target: str, summary: str):
        """仅接收操作摘要，不存档案内容或认证输入。"""
        _audit(self._execute, now, actor, action, target, "success", summary)


def _usage_window(now: int) -> tuple[int, int]:
    """调用占额和后台统计统一使用北京时间自然日的左闭右开区间。"""
    start = now - (now + 28800) % 86400
    return start, start + 86400


class IdentityStorage(StorageProvider):
    """复用组织与会话 SQL，使 SQLite 和 PostgreSQL 的初始化、授权语义一致。"""

    def reserve_model_call(self, channel: str, limit: int, *, run_id: str | None = None,
                           round_no: int = 1, mode: str = "assistant", shadow_limit: int = 0) -> str | None:
        """事务内先占一个调用名额，避免多个服务进程同时突破日限额。"""
        with self._identity_db(write=True) as execute:
            now = int(time())
            # 业务：按 UTC+8 零点切日，超时、失败和中断都可能已计费，不退还名额。
            used = execute("""SELECT COUNT(*) AS calls, COUNT(CASE WHEN mode='shadow' THEN 1 END) AS shadows
                              FROM model_usage WHERE started_at >= ? AND started_at < ?""",
                           _usage_window(now)).fetchone()
            # 业务：影子请求同时占用两种额度，不能抢走全局最后一个名额。
            if used["calls"] >= limit or (mode == "shadow" and (
                    used["shadows"] >= shadow_limit or used["calls"] >= limit - 1)):
                return None
            key = uuid4().hex
            execute("""INSERT INTO model_usage(call_id, started_at, channel, outcome, run_id, round_no, mode)
                       VALUES (?, ?, ?, 'pending', ?, ?, ?)""", (key, now, channel, run_id or key, round_no, mode))
            return key

    def finish_model_call(self, key: str, outcome: str, elapsed: int, stats: dict):
        """仅存数值与固定分类，不存请求、密钥、模型输出或上游错误文本。"""
        with self._identity_db() as execute:
            execute("""UPDATE model_usage SET outcome=?, elapsed_ms=?, prompt_tokens=?, completion_tokens=?,
                       total_tokens=? WHERE call_id=?""",
                    (outcome, elapsed, stats.get("prompt_tokens"), stats.get("completion_tokens"),
                     stats.get("total_tokens"), key))

    def model_usage_today(self) -> dict:
        """仅向管理员汇总今日占用和上游已返回的 token 数。"""
        with self._identity_db() as execute:
            row = execute("""SELECT COUNT(*) AS calls, SUM(total_tokens) AS tokens,
                                    COUNT(*) - COUNT(total_tokens) AS unknown_calls
                             FROM model_usage WHERE started_at >= ? AND started_at < ?""",
                          _usage_window(int(time()))).fetchone()
            # 业务：没有请求时为 0，全部缺报时未知，部分缺报时只累加已知值并标出缺报次数。
            tokens = int(row["tokens"]) if row["tokens"] is not None else None
            return {"calls": row["calls"], "tokens": tokens if row["calls"] else 0,
                    "unknown_calls": row["unknown_calls"]}

    def deliver_message(self, request_id: str, to_role: str, title: str, content: str, *,
                        recipient: str, event: str, permission: str, step: str) -> bool:
        """先抢占业务事件，再写原单留痕。任何一步失败时整笔回滚。"""
        with self._identity_db(write=True) as execute:
            if step:
                # 作用：SQLite 已取得写锁，PG 锁住目标单，防止旧扫描给已推进的步骤发催办。
                lock = " FOR UPDATE" if self.audit_dialect == "postgres" else ""
                if not execute("""SELECT request_id FROM requests WHERE request_id=?
                                  AND status='in_review' AND current_step=?""" + lock, (request_id, step)).fetchone():
                    return False
            mid = uuid4().hex
            inserted = execute("""INSERT INTO inbox (message_id, request_id, recipient, event, permission, title)
                                  VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (recipient, request_id, event) DO NOTHING""",
                               (mid, request_id, recipient, event, permission, title))
            if not inserted.rowcount:
                return False
            trace = execute("""INSERT INTO messages (request_id, to_role, content, created_at)
                               VALUES (?, ?, ?, ?) RETURNING id""",
                            (request_id, to_role, f"{title}\n{content}",
                             datetime.now(timezone.utc).isoformat(timespec="seconds"))).fetchone()
            execute("UPDATE inbox SET trace_id=? WHERE message_id=?", (trace["id"], mid))
            return True

    def list_messages(self, request_id: str) -> list[dict]:
        """保留旧单的角色留痕，新单带回明确收件人供详情裁剪。"""
        with self._identity_db() as execute:
            rows = execute("""SELECT m.*, i.recipient FROM messages m LEFT JOIN inbox i ON i.trace_id=m.id
                              WHERE m.request_id=? ORDER BY m.id""", (request_id,))
            messages = [dict(row) for row in rows.fetchall()]
        for message in messages:
            if isinstance(message["created_at"], datetime):
                message["created_at"] = message["created_at"].isoformat()
        return messages

    def inbox(self, owner: str, permissions: list[str], page: int) -> dict:
        """轮询只取计数。原单落库后才展示，旧留痕不按角色反推工号。"""
        result = {"total": 0, "unread": 0, "items": []}
        if not permissions:
            return result
        marks = ",".join("?" for _ in permissions)
        scope = f"""FROM inbox i JOIN requests r ON r.request_id=i.request_id
                    WHERE i.recipient=? AND i.permission IN ({marks})"""
        with self._identity_db() as execute:
            args = (owner, *permissions)
            counts = execute("SELECT COUNT(*) AS total, COUNT(*)-COUNT(read_at) AS unread " + scope, args)
            result.update(dict(counts.fetchone()))
            if page:
                rows = execute("""SELECT message_id, i.request_id, event, title, read_at,
                                  (SELECT created_at FROM messages WHERE id=i.trace_id) AS created_at,
                                  r.state_json """ + scope + " ORDER BY trace_id DESC LIMIT 10 OFFSET ?",
                               (*args, (page - 1) * 10))
                for row in rows.fetchall():
                    item = dict(row)
                    if isinstance(item["state_json"], str):
                        item["state_json"] = json.loads(item["state_json"])
                    if isinstance(item["created_at"], datetime):
                        item["created_at"] = item["created_at"].isoformat()
                    result["items"].append(item)
        return result

    def read_message(self, owner: str, permissions: list[str], message_id: str) -> bool:
        """收件工号和实时权限均匹配才可写，重复点击保留首次阅读时间。"""
        if not permissions:
            return False
        marks = ",".join("?" for _ in permissions)
        with self._identity_db(write=True) as execute:
            return bool(execute(f"""UPDATE inbox SET read_at=COALESCE(read_at, ?)
                                    WHERE message_id=? AND recipient=? AND permission IN ({marks})""",
                                (int(time()), message_id, owner, *permissions)).rowcount)

    def list_chats(self, owner: str) -> list[dict]:
        """只取目录字段，原问题序列留到打开时再取。"""
        with self._identity_db() as execute:
            rows = execute("""SELECT chat_id, scope, request_id, title, updated_at, revision
                              FROM finance_chats WHERE owner_id = ? ORDER BY updated_at DESC""", (owner,))
            return [dict(row) for row in rows.fetchall()]

    def get_chat(self, owner: str, chat_id: str) -> dict | None:
        with self._identity_db() as execute:
            row = execute("""SELECT chat_id, scope, request_id, revision, turns_json
                             FROM finance_chats WHERE owner_id = ? AND chat_id = ?""", (owner, chat_id)).fetchone()
        if row:
            chat = dict(row)
            chat["turns"] = json.loads(chat.pop("turns_json"))
            return chat
        return None

    def save_chat(self, owner: str, chat: dict) -> bool:
        """首次由服务端生成编号。续问仅更新同账号同版本，不允许插回已清空的会话。"""
        turns = chat["turns"]
        payload = json.dumps(turns, ensure_ascii=False)
        updated = turns[-1]["asked_at"]
        with self._identity_db() as execute:
            if not chat["revision"]:
                execute("""INSERT INTO finance_chats
                           (owner_id, chat_id, scope, request_id, title, updated_at, revision, turns_json)
                           VALUES (?, ?, ?, ?, ?, ?, 1, ?)""",
                        (owner, chat["chat_id"], chat["scope"], chat["request_id"],
                         turns[0]["question"][:32], updated, payload))
                return True
            return execute("""UPDATE finance_chats SET turns_json = ?, updated_at = ?, revision = revision + 1
                              WHERE owner_id = ? AND chat_id = ? AND revision = ?""",
                           (payload, updated, owner, chat["chat_id"], chat["revision"])).rowcount == 1

    def clear_chat(self, owner: str, chat_id: str) -> bool:
        with self._identity_db() as execute:
            return execute("DELETE FROM finance_chats WHERE owner_id = ? AND chat_id = ?",
                           (owner, chat_id)).rowcount == 1

    def query_audit(self, filters: dict, limit: int, offset: int) -> tuple[int, list[dict]]:
        """查询只读，不为查看日志再写一条日志。"""
        with self._identity_db() as execute:
            return query_events(execute, self.audit_dialect, filters, limit, offset)

    @abstractmethod
    def _identity_db(self, *, write: bool = False):
        """在一次事务中提供参数化 execute，退出时提交或回滚。"""

    @contextmanager
    def user_transaction(self, *, write: bool = False):
        """变更前加锁，任一步骤失败均回滚。"""
        with self._identity_db(write=write) as execute:
            yield UserTransaction(execute)

    def seed_org(self, payload: dict) -> None:
        """只在空目录中初始化演示组织，员工和岗位在同一事务中写入。"""
        with self._identity_db() as execute:
            # 业务：S15 已有员工即视为已初始化。升级和日常重启都不得补回已撤销的岗位。
            if execute("SELECT 1 FROM employees LIMIT 1").fetchone():
                return
            # 作用：并发首次启动时保留先提交的档案及指派。
            for emp in payload["employees"].values():
                execute(
                    """INSERT INTO employees (id, name, dept, email, manager, grade)
                       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING""",
                    (emp["id"], emp["name"], emp.get("dept"), emp.get("email"), emp.get("manager"), emp.get("grade")),
                )
            execute("INSERT INTO departments (name) SELECT DISTINCT dept FROM employees "
                    "WHERE TRIM(dept) <> '' ON CONFLICT(name) DO NOTHING")
            for role, employee_id in payload["roles"].items():
                execute(
                    "INSERT INTO approver_roles (role, employee_id) VALUES (?, ?) ON CONFLICT(role) DO NOTHING",
                    (role, employee_id),
                )

    def load_org(self) -> dict:
        """读取完整组织快照，供批量核对档案和岗位。"""
        with self._identity_db() as execute:
            employees = execute("SELECT * FROM employees").fetchall()
            roles = execute("SELECT * FROM approver_roles").fetchall()
        return {
            "employees": {row["id"]: dict(row) for row in employees},
            "roles": {row["role"]: row["employee_id"] for row in roles},
        }

    def get_employee(self, employee_id: str) -> dict | None:
        """读取最新档案，返回独立副本供 OA 使用。"""
        with self._identity_db() as execute:
            row = execute("SELECT * FROM employees WHERE id = ?", (employee_id,)).fetchone()
        return dict(row) if row else None

    def update_employee(self, employee: dict) -> None:
        """只修改已有员工的档案，工号及其关联的历史记录不变。"""
        with self.user_transaction() as tx:
            tx.save_profile(employee["id"], employee)

    def get_approver_id(self, role: str) -> str | None:
        """按岗位读取实时指派，不修改已生成的审批链。"""
        with self.user_transaction() as tx:
            return tx.approver(role)

    def set_approver(self, role: str, employee_id: str | None) -> None:
        """维护模拟 OA 岗位，管理接口在同一事务内另做校验及审计。"""
        with self.user_transaction(write=True) as tx:
            tx.set_approver(role, employee_id)

    def seed_accounts(self, accounts: dict[str, tuple[str, list[str]]]) -> None:
        """把工号作为初始登录名，账号和首次授权在同一事务落库。"""
        with self._identity_db() as execute:
            for employee_id, (password_hash, roles) in accounts.items():
                created = execute(
                    """INSERT INTO auth_accounts (employee_id, login_name, password_hash, updated_at)
                       VALUES (?, ?, ?, ?) ON CONFLICT(employee_id) DO NOTHING""",
                    (employee_id, employee_id, password_hash, int(time())),
                )
                # 业务：哪怕已有账号被撤销了全部角色，重启也不能恢复默认权限。
                if created.rowcount:
                    for role in roles:
                        execute("INSERT INTO account_roles (employee_id, role_code) VALUES (?, ?)", (employee_id, role))

    def get_account(self, login_name: str) -> dict | None:
        """仅在校验口令时读取密码哈希。"""
        with self._identity_db() as execute:
            row = execute(
                "SELECT employee_id, password_hash, enabled FROM auth_accounts WHERE login_name = ?",
                (login_name,),
            ).fetchone()
        return dict(row) if row else None

    def record_audit(self, now: int, actor: str, action: str, target: str, result: str, summary: str) -> None:
        """独立记录未产生数据变更的拒绝事件。"""
        with self._identity_db() as execute:
            _audit(execute, now, actor, action, target, result, summary)

    def initialize_admin(self, employee_id: str, password_hash: str, now: int) -> str:
        """先占用全新工号，再建号授权。已有档案、登录名及管理员均不可覆盖。"""
        with self._identity_db() as execute:
            # 业务：首位管理员独立建档，不能把已有员工（包括无账号者）升级为管理员。
            created = execute(
                """INSERT INTO employees (id, name, dept)
                   SELECT ?, '系统管理员', '系统管理'
                   WHERE EXISTS (SELECT 1 FROM employees)
                     AND NOT EXISTS (SELECT 1 FROM auth_accounts WHERE login_name = ?)
                     AND NOT EXISTS (SELECT 1 FROM account_roles WHERE role_code = 'admin')
                   ON CONFLICT(id) DO NOTHING""",
                (employee_id, employee_id),
            )
            if created.rowcount:
                execute("INSERT INTO departments (name) VALUES ('系统管理') ON CONFLICT(name) DO NOTHING")
                execute(
                    """INSERT INTO auth_accounts (employee_id, login_name, password_hash, updated_at)
                       VALUES (?, ?, ?, ?)""", (employee_id, employee_id, password_hash, now),
                )
                execute("INSERT INTO account_roles VALUES (?, 'admin')", (employee_id,))
                result, summary = "created", "创建独立管理账号，仅授予 admin"
            elif execute(
                """SELECT 1 FROM account_roles r JOIN auth_accounts a ON a.employee_id = r.employee_id
                   WHERE r.employee_id = ? AND a.login_name = ? AND r.role_code = 'admin'""",
                (employee_id, employee_id),
            ).fetchone():
                result, summary = "unchanged", "管理员已存在，保留账号与授权"
            else:
                result, summary = "denied", "组织未初始化或工号、登录名、管理员已存在"
            _audit(execute, now, "local-cli", "admin.init", employee_id, result, summary)
            return result

    def get_login_failures(self, login_key: str) -> dict | None:
        """失败窗口跨进程重启保留，不保存用户输入的登录名。"""
        with self._identity_db() as execute:
            row = execute(
                "SELECT failures, blocked_until FROM login_failures WHERE login_key = ?", (login_key,),
            ).fetchone()
        return dict(row) if row else None

    def fail_login(self, login_key: str, target: str, now: int, until: int) -> None:
        """窗口内原子累加，过期后的首次失败重新计时。"""
        with self._identity_db() as execute:
            execute(
                """INSERT INTO login_failures (login_key, failures, blocked_until) VALUES (?, 1, ?)
                   ON CONFLICT(login_key) DO UPDATE SET
                     failures = CASE WHEN login_failures.blocked_until <= ? THEN 1 ELSE login_failures.failures + 1 END,
                     blocked_until = excluded.blocked_until""",
                (login_key, until, now),
            )
            _audit(execute, now, "anonymous", "login", target, "failed", "账号或口令错误")

    def create_session(self, token_digest: str, employee_id: str, expires_at: int, login_key: str, now: int,
                       password_hash: str) -> bool:
        """每次登录单独保存摘要，登录成功结束此前的失败窗口。"""
        with self._identity_db(write=True) as execute:
            # 业务：验密期间发生重置或停用时，旧校验结果不能再签发新会话。
            if UserTransaction(execute).password_hash(employee_id) != password_hash:
                _audit(execute, now, "anonymous", "login", employee_id, "failed", "账号状态已变更")
                return False
            execute("UPDATE login_failures SET failures = 0, blocked_until = 0 WHERE login_key = ?", (login_key,))
            execute(
                "INSERT INTO auth_sessions (token_digest, employee_id, expires_at) VALUES (?, ?, ?)",
                (token_digest, employee_id, expires_at),
            )
            _audit(execute, now, employee_id, "login", employee_id, "success", "建立会话")
            return True

    def get_session(self, token_digest: str, now: int) -> dict | None:
        """单次联查实时员工和授权，过滤禁用、过期及已撤销的会话。"""
        with self._identity_db() as execute:
            rows = execute(
                """SELECT a.employee_id, e.name, e.dept, r.role_code, s.expires_at
                   FROM auth_sessions s JOIN auth_accounts a ON a.employee_id = s.employee_id
                   JOIN employees e ON e.id = a.employee_id
                   LEFT JOIN account_roles r ON r.employee_id = a.employee_id
                   WHERE s.token_digest = ? AND a.enabled AND s.revoked_at IS NULL AND s.expires_at > ?
                   ORDER BY r.role_code""",
                (token_digest, now),
            ).fetchall()
        if not rows:
            return None
        # 业务：无角色的在职账号仍可确认自己的身份，不自动授予员工权限。
        session = dict(rows[0])
        session.pop("role_code")
        session["roles"] = [row["role_code"] for row in rows if row["role_code"]]
        return session

    def revoke_session(self, token_digest: str, now: int) -> None:
        """在服务端注销，旧 Cookie 即使被重放也无效。"""
        with self._identity_db() as execute:
            row = execute(
                """UPDATE auth_sessions SET revoked_at = ? WHERE token_digest = ? AND revoked_at IS NULL
                   RETURNING employee_id""",
                (now, token_digest),
            ).fetchone()
            if row:
                _audit(execute, now, row["employee_id"], "logout", row["employee_id"], "success", "退出当前会话")

    def revoke_sessions(self, actor: str, employee_id: str, now: int) -> int | None:
        """只撤销仍有效的会话，保留此前的注销时间和其他账号的状态。"""
        with self._identity_db() as execute:
            if not execute("SELECT 1 FROM auth_accounts WHERE employee_id = ?", (employee_id,)).fetchone():
                _audit(execute, now, actor, "sessions.revoke", "unknown", "failed", "目标账号不存在")
                return None
            count = _revoke_all(execute, employee_id, now)
            _audit(execute, now, actor, "sessions.revoke", employee_id, "success", f"撤销 {count} 个有效会话")
            return count
