"""用户管理与本人改密。身份写入只传哈希，审批判断不改历史单据。"""
from collections import Counter
from contextlib import contextmanager
from threading import Lock
from time import time

from argon2.exceptions import VerificationError

from app.adapters.base import StorageProvider
from app.shared.access import PASSWORD_HASHER, ROLE_PERMISSIONS, permissions_for_roles

# 业务：单进程部署下，构链至待办落库之间不能插入人员变更。跨连接管理写仍由数据库锁保护。
routing_lock = Lock()
POSITIONS = {"总经理": "leader.decide", "财务": "payment.confirm"}
ROLE_NAMES = {"employee": "普通员工", "reviewer": "复核人", "leader": "终审人", "cashier": "财务出纳", "admin": "系统管理员"}
PERMISSION_NAMES = {
    "system.manage": "管理组织、账号和会话", "advance.create": "创建事前申请",
    "reimburse.submit": "提交报销", "reimburse.resubmit": "重新提交", "requests.own": "查看本人单据",
    "requests.assigned": "查看待办和经办单据", "originals.read": "查看授权单据原件",
    "review.decide": "复核与退回", "leader.decide": "终审与作废", "payment.confirm": "确认模拟付款",
    "requests.finance": "查看待付及已付单据", "dashboard.overview": "查看财务概览", "dashboard.details": "查看财务明细",
}


class UserConflict(Exception):
    """可由操作者修正的档案冲突或业务限制。"""


def _can(user: dict, permission: str) -> bool:
    """停用或未开户的员工不能承担新任务。"""
    return bool(user.get("enabled")) and permission in permissions_for_roles(user["roles"])


def _check_manager(tx, users: dict, target: str, dept: str, manager: str | None, required: bool):
    """避免无权复核、自批和循环汇报关系。"""
    if not required and not manager:
        return
    if not _can(users.get(manager, {}), "review.decide"):
        raise UserConflict("请选择已启用且有复核权限的直属上级")
    if users[manager]["dept"] != dept:
        raise UserConflict("直属上级必须是同部门复核人")
    if manager in {tx.approver(role) for role in POSITIONS}:
        raise UserConflict("首审不能与终审或付款人重复")
    seen = {target}
    while manager:
        if manager in seen:
            raise UserConflict("不能选择本人或形成循环上下级关系")
        seen.add(manager)
        manager = users.get(manager, {}).get("manager")


def _check_pending(tx, target: str, *, transfer: bool = False, revoking: str | None = None):
    """当前和后续审批按快照保护，付款按实时岗位保护。"""
    cashier = tx.approver("财务")
    for status, state in tx.pending():
        if target == cashier and revoking in (None, "cashier"):
            raise UserConflict("仍有在审或待付款单据，请在付款办结后再变更财务人员")
        if status == "in_review":
            if transfer and (state.get("invoice_input") or {}).get("employee_id") == target:
                raise UserConflict("该员工有在审报销，请在审批办结后再调岗或调整直属上级")
            chain = state.get("approval_chain") or []
            # 业务：已完成的复核只保留历史关联，多角色账号可单独撤销与待办无关的权限。
            if revoking == "reviewer":
                chain = chain[:1] if state.get("current_step") != "leader_decision" else []
            elif revoking == "leader":
                chain = chain[1:]
            elif revoking == "cashier":
                continue
            elif state.get("current_step") == "leader_decision":
                chain = chain[-1:]
            if any(node.get("id") == target for node in chain):
                raise UserConflict("该员工仍有在途审批责任，请在审批办结后再变更")


def _check_admin(users: dict, target: str, action: str):
    """业务：启停与撤权在同一写锁下按有效账号计数。"""
    if _can(users[target], "system.manage") and not any(
        key != target and _can(other, "system.manage") for key, other in users.items()
    ):
        raise UserConflict(f"不能{action}最后一个可用管理员")


def _check_reports(users: dict, target: str):
    """先转交下属，避免调岗或失去复核资格后出现断链。"""
    if any(u["manager"] == target for u in users.values()):
        raise UserConflict("该复核人仍有下属，请先调整员工的直属上级")


def approval_route(storage: StorageProvider, employee: str, roles: list[str]) -> list[dict]:
    """按实际金额所需节点校验实时资格，仅把档案字段写入本单快照。"""
    with storage.user_transaction() as tx:
        users = tx.directory()
        owner = users.get(employee, {})
        # 业务：保留未开通任何登录账号时的离线样票生成能力。
        accounts = any(u["enabled"] is not None for u in users.values())
        seen = {employee}
        chain = []
        for role in [*roles, "财务"]:
            first = role == "直属上级"
            target = owner.get("manager") if first else tx.approver(role)
            user = users.get(target)
            permission = "review.decide" if first else POSITIONS[role]
            if (not user or target in seen or (accounts and not _can(user, permission))
                    or (first and user["dept"] != owner.get("dept"))):
                raise UserConflict(role)
            seen.add(target)
            if role != "财务":
                chain.append({"role": role, **{k: user[k] for k in ("id", "name", "dept", "grade", "email", "manager")}})
        return chain


def _hash(password: str) -> str:
    """与管理员初始化沿用相同长度和哈希策略。"""
    if not 12 <= len(password) <= 1024 or not password.strip():
        raise UserConflict("密码须为 12 至 1024 个字符且不能全为空白")
    return PASSWORD_HASHER.hash(password)


class UserService:
    """以员工档案为主维护账号，所有管理写入共用同一授权和审计边界。"""

    def __init__(self, storage: StorageProvider):
        self.storage = storage

    @contextmanager
    def _management(self, actor: str):
        """复核等待写锁期间的管理授权，成功变更与审计共同提交。"""
        with routing_lock, self.storage.user_transaction(write=True) as tx:
            users = tx.directory()
            if not _can(users.get(actor, {}), "system.manage"):
                raise UserConflict("管理权限已失效，请重新登录")
            yield tx, users

    def organization(self) -> dict:
        """角色矩阵取实际权限并集，岗位只显示符合条件的候选人。"""
        with self.storage.user_transaction() as tx:
            users = tx.directory()
            counts = Counter(u["dept"] for u in users.values())
            departments = [dict(name=name, enabled=enabled, count=counts[name])
                           for name, enabled in tx.departments().items()]
            positions = []
            for role, permission in POSITIONS.items():
                current = tx.approver(role)
                candidates = [dict(id=k, name=u["name"], dept=u["dept"]) for k, u in users.items()
                              if _can(u, permission)]
                positions.append(dict(role=role, current=current, name=users.get(current, {}).get("name"),
                                      candidates=candidates))
        return dict(departments=departments, positions=positions, permissions=PERMISSION_NAMES,
                    matrix=[dict(code=code, name=ROLE_NAMES[code], permissions=sorted(perms))
                            for code, perms in ROLE_PERMISSIONS.items()])

    def department(self, actor: str, current: str | None, name: str | None):
        """部门名沿用档案字段，停用时包括未开户和停用员工在内都必须迁出。"""
        with self._management(actor) as (tx, users):
            departments = tx.departments()
            if current is not None and not departments.get(current):
                raise UserConflict("部门不存在或已停用")
            if name is not None and name.casefold() in {key.strip().casefold() for key in departments}:
                raise UserConflict("部门名称已存在")
            if name is None and any(u["dept"] == current for u in users.values()):
                raise UserConflict("部门仍有关联员工，请先调岗后再停用")
            tx.save_department(current, name)
            action = "create" if current is None else "rename" if name else "disable"
            summary = "新建部门" if current is None else f"部门改名为{name}" if name else "停用空部门"
            tx.audit(int(time()), actor, "department." + action, current or name, summary)

    def role(self, actor: str, target: str, role: str, grant: bool):
        """逐项增减内置角色，禁止覆盖无关授权或移除尚未转交的责任。"""
        with self._management(actor) as (tx, users):
            user = users.get(target)
            if not user or user["enabled"] is None:
                raise UserConflict("请选择已开通账号的员工")
            if role not in ROLE_PERMISSIONS or grant == (role in user["roles"]):
                raise UserConflict("角色无效或授权状态已变化，请刷新列表")
            if grant and role == "employee":
                if target in {tx.approver(r) for r in POSITIONS}:
                    raise UserConflict("请先移交终审或付款岗位，避免处理本人报销")
                _check_manager(tx, users, target, user["dept"], user["manager"], True)
            if not grant:
                if role == "admin":
                    _check_admin(users, target, "撤权")
                if role in ("reviewer", "leader", "cashier"):
                    _check_pending(tx, target, revoking=role)
                    if role == "reviewer":
                        _check_reports(users, target)
                    if any(perm in ROLE_PERMISSIONS[role] and tx.approver(r) == target for r, perm in POSITIONS.items()):
                        raise UserConflict("请先移交终审或付款岗位再撤销角色")
            tx.change_role(target, role, grant)
            action, label = ("grant", "授予") if grant else ("revoke", "撤销")
            tx.audit(int(time()), actor, "role." + action, target, label + ROLE_NAMES[role])

    def assign(self, actor: str, role: str, target: str):
        """维护全局终审与财务，首审按每位员工的直属上级维护。"""
        with self._management(actor) as (tx, users):
            user = users.get(target, {})
            if role not in POSITIONS or not _can(user, POSITIONS[role]):
                raise UserConflict("请选择已启用且具备对应岗位权限的员工")
            current = tx.approver(role)
            if target in {tx.approver(r) for r in POSITIONS}:
                raise UserConflict("终审和付款不得重复指派")
            if _can(user, "reimburse.submit"):
                raise UserConflict("请先撤销普通员工角色，避免处理本人报销")
            _check_reports(users, target)
            if current:
                _check_pending(tx, current)
            tx.set_approver(role, target)
            tx.audit(int(time()), actor, "assignment.change", target, f"{role}指派变更，原工号 {current or '未设置'}")

    def search(self, employee_id: str, name: str, dept: str, status: str) -> dict:
        """工号与姓名模糊匹配，表单选项取未过滤的完整组织。"""
        with self.storage.user_transaction() as tx:
            users = tx.directory()
            departments = [name for name, enabled in tx.departments().items() if enabled]
            assigned = {tx.approver(role) for role in POSITIONS}
        items, managers = [], []
        for key, user in users.items():
            if _can(user, "review.decide") and key not in assigned:
                managers.append({"id": key, "name": user["name"], "dept": user["dept"]})
            current = "unopened" if user["enabled"] is None else "enabled" if user["enabled"] else "disabled"
            if (employee_id.strip().casefold() in key.casefold() and name.strip().casefold() in user["name"].casefold()
                    and (not dept or user["dept"] == dept) and (not status or current == status)):
                items.append({
                    **{field: user[field] for field in ("id", "name", "dept", "manager", "email", "grade")},
                    "roles": sorted(user["roles"]), "status": current, "manager_name": users.get(user["manager"], {}).get("name"),
                    "needs_manager": "reimburse.submit" in permissions_for_roles(user["roles"]),
                })
        grades = sorted({u["grade"] for u in users.values() if u["grade"]})
        return dict(items=items, departments=departments, managers=managers, grades=grades)

    def manage(self, actor: str, target: str, action: str, *, profile: dict | None = None,
               password: str | None = None, manager: str | None = None):
        """动作由路由固定，客户端不能指定角色或修改工号。"""
        password_hash = _hash(password) if password is not None else None
        with self._management(actor) as (tx, users):
            user = users.get(target)
            now = int(time())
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
                moved = action == "edit" and user["dept"] != profile["dept"]
                if action == "edit":
                    _check_pending(tx, target, transfer=moved or user["manager"] != profile["manager"])
                    if moved:
                        _check_reports(users, target)
                if not tx.departments().get(profile["dept"]):
                    raise UserConflict("请选择已启用的部门")
                if profile["grade"] and profile["grade"] not in {u["grade"] for u in users.values()}:
                    raise UserConflict("请选择已有职级")
                required = action != "edit" or "reimburse.submit" in permissions_for_roles(user["roles"])
                _check_manager(tx, users, target, profile["dept"], profile["manager"], required)
                tx.save_profile(target, profile, create=action == "create")
                summary = "编辑员工资料"
                if action == "edit" and (moved or user["manager"] != profile["manager"]):
                    summary = f"部门 {profile['dept']}，直属上级 {profile['manager'] or '未设置'}"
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
                    _check_admin(users, target, "停用")
                    _check_pending(tx, target)
                    _check_reports(users, target)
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
