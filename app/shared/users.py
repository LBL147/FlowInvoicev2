"""用户管理与本人改密。身份写入只传哈希，审批判断不改历史单据。"""
from time import time

from argon2.exceptions import VerificationError

from app.adapters.base import StorageProvider
from app.shared.access import PASSWORD_HASHER, permissions_for_roles


class UserConflict(Exception):
    """可由操作者修正的档案冲突或业务限制。"""


def _can(user: dict, permission: str) -> bool:
    """停用或未开户的员工不能承担新任务。"""
    return bool(user.get("enabled")) and permission in permissions_for_roles(user["roles"])


def _check_manager(users: dict, target: str, manager: str | None, required: bool):
    """避免无权复核、自批和循环汇报关系。"""
    if not required and not manager:
        return
    if not _can(users.get(manager, {}), "review.decide"):
        raise UserConflict("请选择已启用且有复核权限的直属上级")
    seen = {target}
    while manager:
        if manager in seen:
            raise UserConflict("不能选择本人或形成循环上下级关系")
        seen.add(manager)
        manager = users.get(manager, {}).get("manager")


def _check_pending(tx, target: str):
    """当前和后续审批按快照保护，付款按实时岗位保护。"""
    cashier = tx.approver("财务")
    for status, state in tx.pending():
        if target == cashier:
            raise UserConflict("仍有在审或待付款单据，请在付款办结后再变更财务人员")
        if status == "in_review":
            chain = state.get("approval_chain") or []
            if state.get("current_step") == "leader_decision":
                chain = chain[-1:]  # 业务：已完成的复核只保留历史关联。
            if any(node.get("id") == target for node in chain):
                raise UserConflict("该员工仍有在途审批责任，请在审批办结后再变更")


def _hash(password: str) -> str:
    """与管理员初始化沿用相同长度和哈希策略。"""
    if not 12 <= len(password) <= 1024 or not password.strip():
        raise UserConflict("密码须为 12 至 1024 个字符且不能全为空白")
    return PASSWORD_HASHER.hash(password)


class UserService:
    """以员工档案为主维护账号，所有管理写入共用同一授权和审计边界。"""

    def __init__(self, storage: StorageProvider):
        self.storage = storage

    def search(self, employee_id: str, name: str, dept: str, status: str) -> dict:
        """工号与姓名模糊匹配，表单选项取未过滤的完整组织。"""
        with self.storage.user_transaction() as tx:
            users = tx.directory()
        items, managers = [], []
        for key, user in users.items():
            if _can(user, "review.decide"):
                managers.append({"id": key, "name": user["name"]})
            current = "unopened" if user["enabled"] is None else "enabled" if user["enabled"] else "disabled"
            if (employee_id.strip().casefold() in key.casefold() and name.strip().casefold() in user["name"].casefold()
                    and (not dept or user["dept"] == dept) and (not status or current == status)):
                items.append({
                    **{field: user[field] for field in ("id", "name", "dept", "manager", "email", "grade")},
                    "status": current, "manager_name": users.get(user["manager"], {}).get("name"),
                    "needs_manager": "reimburse.submit" in permissions_for_roles(user["roles"]),
                })
        departments = sorted({u["dept"] for u in users.values() if u["dept"]})
        grades = sorted({u["grade"] for u in users.values() if u["grade"]})
        return dict(items=items, departments=departments, managers=managers, grades=grades)

    def manage(self, actor: str, target: str, action: str, *, profile: dict | None = None,
               password: str | None = None, manager: str | None = None):
        """动作由路由固定，客户端不能指定角色或修改工号。"""
        password_hash = _hash(password) if password is not None else None
        with self.storage.user_transaction(write=True) as tx:
            users = tx.directory()
            user = users.get(target)
            now = int(time())
            # 作用：等待写锁或计算哈希期间管理员可能已被停用。
            if not _can(users.get(actor, {}), "system.manage"):
                raise UserConflict("管理权限已失效，请重新登录")
            if action == "create":
                if user:
                    raise UserConflict("工号已存在，请在原档案上操作")
            elif not user:
                raise UserConflict("员工档案不存在，请刷新列表")
            if action in ("create", "open"):
                if (user and user["enabled"] is not None) or any(u["login_name"] == target for u in users.values()):
                    raise UserConflict("账号已开通或登录名已被占用")
                if action == "open":
                    profile = {**user, "manager": manager}
                    if manager != user["manager"]:
                        _check_pending(tx, target)
            elif action != "edit" and user["enabled"] is None:
                raise UserConflict("该员工尚未开通账号")

            if profile is not None:
                if action == "edit":
                    _check_pending(tx, target)
                if profile["dept"] not in {u["dept"] for u in users.values()}:
                    raise UserConflict("请选择已有部门")
                if profile["grade"] and profile["grade"] not in {u["grade"] for u in users.values()}:
                    raise UserConflict("请选择已有职级")
                required = action != "edit" or "reimburse.submit" in permissions_for_roles(user["roles"])
                _check_manager(users, target, profile["manager"], required)
                tx.save_profile(target, profile, create=action == "create")
                summary = "编辑员工资料"
                if action in ("create", "open"):
                    tx.open_account(target, password_hash, "employee", now)
                    summary = "新增员工并开通普通账号" if action == "create" else "已有档案开通普通账号"
            elif action == "reset":
                # 业务：管理员修改本人密码也须验证原密码。
                if actor == target:
                    raise UserConflict("请通过修改密码入口验证本人当前密码")
                tx.replace_password(target, password_hash, now)
                summary = "重置密码并撤销会话"
            elif action in ("enable", "disable"):
                enabled = action == "enable"
                if bool(user["enabled"]) == enabled:
                    raise UserConflict("账号状态已变更，请刷新列表")
                if not enabled:
                    if _can(user, "system.manage") and not any(
                        key != target and _can(other, "system.manage") for key, other in users.items()
                    ):
                        raise UserConflict("不能停用最后一个可用管理员")
                    _check_pending(tx, target)
                tx.set_enabled(target, enabled, now)
                summary = "启用账号" if enabled else "停用账号并撤销会话"
            else:
                raise UserConflict("不支持的账号操作")
            tx.audit(now, actor, f"user.{action}", target, summary)

    def change_password(self, actor: str, current: str, new: str):
        """本人先验旧密码，提交时复核账号，防止覆盖并发重置。"""
        with self.storage.user_transaction() as tx:
            original = tx.password_hash(actor)
        try:
            if not original or not PASSWORD_HASHER.verify(original, current):
                raise UserConflict("当前密码不正确")
        except VerificationError:
            raise UserConflict("当前密码不正确") from None
        if current == new:
            raise UserConflict("新密码不能与当前密码相同")
        password_hash = _hash(new)
        with self.storage.user_transaction(write=True) as tx:
            if tx.password_hash(actor) != original:
                raise UserConflict("账号状态已变更，请重新登录")
            now = int(time())
            tx.replace_password(actor, password_hash, now)
            tx.audit(now, actor, "password.change", actor, "本人修改密码并撤销会话")
