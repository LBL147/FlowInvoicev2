"""员工档案、账号管理与本人改密的 HTTP 边界。"""
from datetime import date
from time import time
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool, StringConstraints
from starlette.concurrency import run_in_threadpool

from app.api.auth import SESSION_COOKIE, CurrentUser, SessionInfo, get_admin
from app.core import config
from app.shared.policies.versions import Parameters, change_policy, settings
from app.shared.audit import ACTIONS, RESULTS, list_audit
from app.shared.users import UserConflict, UserService

router = APIRouter(tags=["用户管理"])
Admin = Annotated[SessionInfo, Depends(get_admin)]
EmployeeId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
Password = Annotated[SecretStr, Field(min_length=12, max_length=1024)]


class Profile(BaseModel):
    """仅允许修改可维护的档案字段。"""
    model_config = ConfigDict(extra="forbid")
    name: Label
    dept: Label
    manager: EmployeeId | None = None
    email: str | None = Field(default=None, max_length=254, pattern=r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
    grade: Label | None = None


class CreateUser(Profile):
    """新员工必须指定可复核的上级。"""
    employee_id: EmployeeId
    manager: EmployeeId
    password: Password


class NewPassword(BaseModel):
    """密码不写进模型的可读表示，拒绝额外身份和授权字段。"""
    model_config = ConfigDict(extra="forbid")
    password: Password


class OpenAccount(NewPassword):
    """原档案保留资料，补齐直属上级。"""
    manager: EmployeeId


class ChangePassword(NewPassword):
    """本人改密必须提交原密码。"""
    current_password: SecretStr = Field(min_length=1, max_length=1024)


class AccountStatus(BaseModel):
    """传入明确目标状态，避免重复提交反向切换。"""
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool


async def handle_user_conflict(request: Request, exc: UserConflict):
    """仅记录已存在的目标工号，未知目标沿用路由模板。"""
    storage = request.app.state.container.storage
    target = request.path_params.get("target") or getattr(request.state, "audit_target", None)
    if not target or not await run_in_threadpool(storage.get_employee, target):
        target = request.scope["route"].path
    await run_in_threadpool(
        request.app.state.container.storage.record_audit, int(time()), request.state.employee_id,
        "access", target, "denied", str(exc),
    )
    return JSONResponse({"detail": str(exc)}, status_code=409)


def user_service(request: Request) -> UserService:
    """复用本次请求的存储和事务适配器。"""
    return UserService(request.app.state.container.storage)


Service = Annotated[UserService, Depends(user_service)]


class PolicyBase(BaseModel):
    """所有写请求须指明当前页面所依据的生效版。"""
    model_config = ConfigDict(extra="forbid")
    base: Label


class PolicyDraft(PolicyBase):
    draft_id: Label | None
    values: Parameters


class PolicyPublish(PolicyBase):
    draft_id: Label


class PolicyRestore(PolicyBase):
    restore: Label


@router.get("/api/admin/settings")
def read_settings(admin: Admin, service: Service, request: Request) -> dict:
    """仅返回模型状态与汇总，不提供私有配置或连接信息。"""
    online = getattr(request.app.state, "assistant_tool", None)
    review = getattr(request.app.state, "review_client", None)
    return {**settings(service.storage, admin.employee_id), "model_configured": bool(review or online),
            "model_usage": {**service.storage.model_usage_today(), "limit": config.LLM_DAILY_CALLS}}


@router.put("/api/admin/settings/draft", status_code=204)
def save_draft(body: PolicyDraft, admin: Admin, service: Service) -> None:
    """保存本人草稿，读取设置即可预览。"""
    change_policy(service, admin.employee_id, body.base, draft_id=body.draft_id, values=body.values)


@router.post("/api/admin/settings/publish", status_code=204)
def publish(body: PolicyPublish, admin: Admin, service: Service) -> None:
    """只接受已保存的草稿。"""
    change_policy(service, admin.employee_id, body.base, draft_id=body.draft_id)


@router.post("/api/admin/settings/restore", status_code=204)
def restore_policy(body: PolicyRestore, admin: Admin, service: Service) -> None:
    """回退也产生新的生效版。"""
    change_policy(service, admin.employee_id, body.base, restore=body.restore)


class AuditQuery(BaseModel):
    """只接受精确工号和封闭的操作、结果枚举。"""
    model_config = ConfigDict(extra="forbid")
    start: str | None = Field(None, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    end: str | None = Field(None, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    actor: EmployeeId | None = None
    target: EmployeeId | None = None
    action: str | None = None
    result: str | None = None
    page: int = Field(1, ge=1, le=10000000)
    size: int = Field(20, ge=1, le=100)


@router.get("/api/admin/audit", tags=["系统管理"])
def audit(request: Request, admin: Admin, query: Annotated[AuditQuery, Query()]) -> dict:
    """只读分页，同一字段不可多次传入。"""
    try:
        if (len(request.query_params.multi_items()) != len(request.query_params)
                or query.action is not None and query.action not in ACTIONS
                or query.result is not None and query.result not in RESULTS
                or (date.fromisoformat(query.start) if query.start else date.min)
                > (date.fromisoformat(query.end) if query.end else date.max)):
            raise ValueError
    except ValueError:
        raise HTTPException(422, "请检查审计查询条件和日期范围") from None
    return list_audit(request.app.state.container.storage, query.model_dump(exclude={"page", "size"}),
                      query.page, query.size)


class Department(BaseModel):
    """提供原名时改名，省略原名时新建。"""
    model_config = ConfigDict(extra="forbid")
    current: Label | None = None
    name: Label


class DisableDepartment(BaseModel):
    """按当前名称停用。"""
    model_config = ConfigDict(extra="forbid")
    name: Label


class RoleChange(BaseModel):
    """单次仅改变一项内置授权。"""
    model_config = ConfigDict(extra="forbid")
    role: Label
    grant: StrictBool


class Assignment(BaseModel):
    """公司级岗位和对应工号。"""
    model_config = ConfigDict(extra="forbid")
    role: Literal["总经理", "财务"]
    employee_id: EmployeeId


@router.get("/api/admin/organization")
def organization(admin: Admin, service: Service) -> dict:
    """获取部门、权限矩阵和实际指派。"""
    return service.organization()


@router.put("/api/admin/departments", status_code=204)
def department(body: Department, admin: Admin, service: Service) -> None:
    """创建或重命名部门。"""
    service.department(admin.employee_id, body.current, body.name)


@router.post("/api/admin/departments/disable", status_code=204)
def disable_department(body: DisableDepartment, admin: Admin, service: Service) -> None:
    """停用无员工的部门。"""
    service.department(admin.employee_id, body.name, None)


@router.put("/api/admin/users/{target}/roles", status_code=204)
def change_role(target: EmployeeId, body: RoleChange, admin: Admin, service: Service) -> None:
    """授予或撤销内置角色。"""
    service.role(admin.employee_id, target, body.role, body.grant)


@router.put("/api/admin/assignments", status_code=204)
def assign(body: Assignment, admin: Admin, service: Service, request: Request) -> None:
    """调整实际终审或付款人员。"""
    request.state.audit_target = body.employee_id
    service.assign(admin.employee_id, body.role, body.employee_id)


@router.get("/api/admin/users")
def list_users(admin: Admin, service: Service, employee_id: str = "", name: str = "", dept: str = "",
               status: Literal["", "enabled", "disabled", "unopened"] = "") -> dict:
    """仅向管理员提供筛选结果和可选组织资料。"""
    return service.search(employee_id, name, dept, status)


@router.post("/api/admin/users", status_code=204)
def create_user(body: CreateUser, admin: Admin, service: Service, request: Request) -> None:
    """建档与开户一次完成。"""
    request.state.audit_target = body.employee_id
    service.manage(admin.employee_id, body.employee_id, "create", profile=body.model_dump(include=set(Profile.model_fields)),
                   password=body.password.get_secret_value())


@router.put("/api/admin/users/{target}", status_code=204)
def edit_user(target: EmployeeId, body: Profile, admin: Admin, service: Service) -> None:
    """保存固定工号的员工资料。"""
    service.manage(admin.employee_id, target, "edit", profile=body.model_dump())


@router.post("/api/admin/users/{target}/account", status_code=204)
def open_account(target: EmployeeId, body: OpenAccount, admin: Admin, service: Service) -> None:
    """为已有档案开通普通员工账号。"""
    service.manage(admin.employee_id, target, "open", manager=body.manager, password=body.password.get_secret_value())


@router.put("/api/admin/users/{target}/status", status_code=204)
def set_status(target: EmployeeId, body: AccountStatus, admin: Admin, service: Service) -> None:
    """仅启停登录，不删除档案。"""
    service.manage(admin.employee_id, target, "enable" if body.enabled else "disable")


@router.post("/api/admin/users/{target}/password", status_code=204)
def reset_password(target: EmployeeId, body: NewPassword, admin: Admin, service: Service) -> None:
    """管理员重置并撤销目标的全部会话。"""
    service.manage(admin.employee_id, target, "reset", password=body.password.get_secret_value())


@router.post("/api/auth/password", status_code=204)
def change_password(body: ChangePassword, user: CurrentUser, service: Service, request: Request, response: Response) -> None:
    """目标只取当前会话，改密后重新登录。"""
    service.change_password(user.employee_id, body.current_password.get_secret_value(), body.password.get_secret_value())
    response.delete_cookie(SESSION_COOKIE, path="/api", httponly=True, secure=request.url.scheme == "https")
