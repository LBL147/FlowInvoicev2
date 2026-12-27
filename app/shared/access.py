"""共享身份服务。认证依据来自服务端账号和会话，角色只代表动作权限。"""
import hashlib
import hmac
import secrets
from time import time

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

from app.adapters.base import StorageProvider

SESSION_SECONDS = 8 * 60 * 60
PASSWORD_HASHER = PasswordHasher()

# 业务：聚合查看与原件查看分别授权。审批、付款还需结合具体单据指派和状态。
ROLE_PERMISSIONS = {
    "employee": {"advance.create", "reimburse.submit", "reimburse.resubmit", "requests.own", "originals.read"},
    "reviewer": {"requests.assigned", "review.decide", "originals.read"},
    "leader": {"requests.assigned", "leader.decide", "originals.read", "dashboard.overview"},
    "cashier": {"requests.finance", "payment.confirm", "dashboard.overview", "dashboard.details"},
}


def _digest_token(token: str) -> str:
    """统一会话查找键，创建、读取和撤销均不向存储层传递原始令牌。"""
    return hashlib.sha256(token.encode()).hexdigest()


class AccessService:
    """管理演示账号和持久会话，供 HTTP 层校验当前身份。"""

    def __init__(self, storage: StorageProvider):
        self.storage = storage
        # 作用：未知登录名也执行一次密码验证，降低按耗时探测账号的差异。
        self._dummy_hash = PASSWORD_HASHER.hash(secrets.token_urlsafe(32))

    def seed_demo_accounts(self, roles: dict[str, list[str]], password: str) -> None:
        """显式提供本地初始口令后建号，每人独立生成随机盐。"""
        if not 12 <= len(password) <= 1024:
            raise ValueError("演示初始口令长度应为 12 至 1024 个字符")
        # 作用：先在数据库事务外计算 Argon2id 哈希，避免持锁等待。
        accounts = {emp: (PASSWORD_HASHER.hash(password), codes) for emp, codes in roles.items()}
        self.storage.seed_accounts(accounts)

    def login(self, username: str, password: str) -> str | None:
        """校验凭据并签发独立随机会话，原始令牌只交给 Cookie。"""
        account = self.storage.get_account(username)
        try:
            PASSWORD_HASHER.verify(account["password_hash"] if account else self._dummy_hash, password)
        except VerificationError:
            return None
        # 业务：禁用账号和口令错误对外表现一致。
        if not account or not account["enabled"]:
            return None
        token = secrets.token_urlsafe(32)
        self.storage.create_session(_digest_token(token), account["employee_id"], int(time()) + SESSION_SECONDS)
        return token

    def get_identity(self, token: str) -> dict | None:
        """每次访问重新核验账号和角色，刷新时恢复同一会话的 CSRF 值。"""
        session = self.storage.get_session(_digest_token(token), int(time()))
        if not session:
            return None
        # 业务：多角色权限合并去重，未知角色不获得任何默认权限。
        session["permissions"] = sorted({
            permission for role in session["roles"] for permission in ROLE_PERMISSIONS.get(role, ())
        })
        # 作用：以高熵会话令牌为密钥派生独立用途的校验值，无需存储明文或进程级密钥。
        session["csrf_token"] = hmac.digest(token.encode(), b"flowinvoice-csrf", "sha256").hex()
        return session

    def logout(self, token: str) -> None:
        """仅撤销此次登录，其他设备仍可独立退出。"""
        self.storage.revoke_session(_digest_token(token), int(time()))
