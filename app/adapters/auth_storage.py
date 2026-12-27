"""两种关系库存储共用的组织和身份读写，事务与占位符由各驱动适配。"""
from abc import abstractmethod
from time import time

from app.adapters.base import StorageProvider

# 作用：员工建表后追加三张表。两库均用 UTC 秒，避免本地时区和字符串比较差异。
AUTH_SCHEMA = """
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
"""


class IdentityStorage(StorageProvider):
    """复用组织与会话 SQL，使 SQLite 和 PostgreSQL 的初始化、授权语义一致。"""

    @abstractmethod
    def _identity_db(self):
        """在一次事务中提供参数化 execute，退出时提交或回滚。"""

    def seed_org(self, payload: dict) -> None:
        """按工号更新档案，补齐缺失的审批映射，保留额外员工和既有指派。"""
        with self._identity_db() as execute:
            # 作用：原地更新，避免删除被登录账号引用的员工。
            for emp in payload["employees"].values():
                execute(
                    """INSERT INTO employees (id, name, dept, email, manager, grade)
                       VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET name=excluded.name, dept=excluded.dept,
                           email=excluded.email, manager=excluded.manager, grade=excluded.grade""",
                    (emp["id"], emp["name"], emp.get("dept"), emp.get("email"), emp.get("manager"), emp.get("grade")),
                )
            for role, employee_id in payload["roles"].items():
                execute(
                    "INSERT INTO approver_roles (role, employee_id) VALUES (?, ?) ON CONFLICT(role) DO NOTHING",
                    (role, employee_id),
                )

    def load_org(self) -> dict:
        """读取组织架构，供模拟 OA 装载员工和审批角色。"""
        with self._identity_db() as execute:
            employees = execute("SELECT * FROM employees").fetchall()
            roles = execute("SELECT * FROM approver_roles").fetchall()
        return {
            "employees": {row["id"]: dict(row) for row in employees},
            "roles": {row["role"]: row["employee_id"] for row in roles},
        }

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

    def create_session(self, token_digest: str, employee_id: str, expires_at: int) -> None:
        """每次登录单独保存摘要，避免同一员工的多端会话互相覆盖。"""
        with self._identity_db() as execute:
            execute(
                "INSERT INTO auth_sessions (token_digest, employee_id, expires_at) VALUES (?, ?, ?)",
                (token_digest, employee_id, expires_at),
            )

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
            execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE token_digest = ? AND revoked_at IS NULL",
                (now, token_digest),
            )
