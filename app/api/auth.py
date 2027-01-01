"""会话接入层。登录签发同源 Cookie，受保护接口复用当前用户依赖。"""
from secrets import compare_digest
from time import time
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.exception_handlers import http_exception_handler, request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.api.schemas import LoginRequest, RevokeSessions, RevokedSessions, SessionInfo
from app.shared.access import SESSION_SECONDS, LoginLimited

router = APIRouter(prefix="/api/auth", tags=["账号与会话"])
admin_router = APIRouter(prefix="/api/admin", tags=["系统管理"])
SESSION_COOKIE = "flowinvoice_session"


async def handle_access_error(request: Request, exc: HTTPException) -> Response:
    """记录拒绝和隐藏资源的 404，只使用路由模板，排除原件键、请求体和查询参数。"""
    route = request.scope.get("route")
    # 作用：错误口令、限速和撤销未知账号已在身份事务中记录。
    missing_comment = (route and route.path.endswith("/decide") and exc.status_code == 400
                       and exc.detail == "存在未通过的合规检查项，批准前请填写审批意见（特批理由）")
    if route and (exc.status_code in (401, 403, 404) or missing_comment) and not (
        (route.endpoint is login and exc.status_code == 401)
        or (route.endpoint is revoke_sessions and exc.status_code == 404)
    ):
        actor = getattr(request.state, "employee_id", "anonymous")
        await run_in_threadpool(
            request.app.state.container.storage.record_audit, int(time()), actor, "access",
            route.path, "denied" if exc.status_code != 404 else "not_found",
            "审批意见缺失" if missing_comment else f"{request.method} {exc.status_code}",
        )
    return await http_exception_handler(request, exc)


async def handle_validation_error(request: Request, exc: RequestValidationError) -> Response:
    """身份表单不回显校验失败的原始输入，保留业务接口的既有错误结构。"""
    # 作用：缺少字段等错误可能将整个请求体带入 FastAPI 默认 422 响应。
    if request.url.path == "/api/admin/audit":
        return JSONResponse({"detail": "请检查日期、工号和分页参数"}, status_code=422)
    if request.url.path.startswith("/api/admin/settings"):
        return JSONResponse({"detail": "请检查版本、制度依据、金额（正数，最多两位小数）及整点时限（0～8760 小时）"}, status_code=422)
    if request.scope.get("endpoint") is login:
        exc = RequestValidationError([{"type": "value_error", "loc": ["body"], "msg": "登录参数无效"}])
    elif request.url.path.startswith(("/api/admin/", "/api/auth/password")):
        # 作用：只根据服务端已知字段选择提示，额外字段名和原始值也可能含凭据。
        fields = {error["loc"][-1] for error in exc.errors() if error.get("loc")}
        detail = "请检查工号、员工资料和提交字段"
        if "password" in fields:
            detail = "密码须为 12 至 1024 个字符"
        elif "current_password" in fields:
            detail = "请输入当前密码"
        elif "email" in fields:
            detail = "请输入有效邮箱"
        return JSONResponse({"detail": detail}, status_code=422)
    return await request_validation_exception_handler(request, exc)


def get_current_user(
    request: Request, response: Response, x_csrf_token: str | None = Header(default=None),
) -> SessionInfo:
    """从服务端恢复身份，所有使用该依赖的写请求必须通过本会话 CSRF 校验。"""
    token = request.cookies.get(SESSION_COOKIE)
    identity = request.app.state.container.access.get_identity(token) if token else None
    if not identity:
        raise HTTPException(401, "请重新登录")
    # 作用：CSRF 或权限校验失败也只审计服务端已确认的身份。
    request.state.employee_id = identity["employee_id"]
    # 作用：校验必须先于任何业务写入和注销，比较字节避免非法字符触发 500。
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        if not x_csrf_token or not compare_digest(x_csrf_token.encode(), identity["csrf_token"].encode()):
            raise HTTPException(403, "CSRF 校验失败")
    response.headers["Cache-Control"] = "no-store"
    return SessionInfo.model_validate(identity)


CurrentUser = Annotated[SessionInfo, Depends(get_current_user)]


async def check_business_session(request: Request, user: CurrentUser) -> None:
    """业务路由共用会话依赖。旧客户端提交的身份只能用于一致性检查。"""
    # 业务：读请求的 employee_id 等是列表筛选条件，不作为操作者身份。
    if request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    fields = request.query_params.multi_items()
    media_type = request.headers.get("content-type", "").split(";")[0].lower().strip()
    # 作用：复用框架缓存的表单或 JSON，检查重复表单项，上传文件不再读入内存。
    if media_type in {"multipart/form-data", "application/x-www-form-urlencoded"}:
        fields.extend((await request.form()).multi_items())
    elif (not media_type or media_type == "application/json" or media_type.endswith("+json")) and await request.body():
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "请求格式错误")
        if isinstance(body, dict):
            fields.extend(body.items())
    if any(value != user.employee_id for key, value in fields if key in {"employee_id", "actor"}):
        raise HTTPException(403, "请求身份与当前登录用户不一致")


def require_permission(user: SessionInfo, *permissions: str) -> None:
    """校验业务入口权限，具体单据的步骤和指派仍由原服务核验。"""
    if not set(permissions).intersection(user.permissions):
        raise HTTPException(403, "当前账号无权执行此操作")


@router.post("/login", summary="登录账号")
def login(body: LoginRequest, request: Request, response: Response) -> SessionInfo:
    """登录前尚无 CSRF 令牌，仅允许 JSON 请求并拒绝浏览器跨源提交。"""
    if request.headers.get("sec-fetch-site", "same-origin") not in {"same-origin", "none"}:
        raise HTTPException(403, "禁止跨源登录")
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "请使用 application/json")
    access = request.app.state.container.access
    try:
        token = access.login(body.username, body.password.get_secret_value())
    except LoginLimited as exc:
        raise HTTPException(429, "登录失败次数过多，请稍后重试", headers={"Retry-After": str(exc.retry_after)}) from None
    # 作用：与 me 共用实时身份查询，避免登录成功响应使用过时角色。
    identity = access.get_identity(token) if token else None
    if not identity:
        raise HTTPException(401, "账号或口令错误")
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        SESSION_COOKIE, token, max_age=SESSION_SECONDS, path="/api", httponly=True,
        secure=request.url.scheme == "https", samesite="lax",
    )
    return SessionInfo.model_validate(identity)


@router.get("/me", summary="恢复当前登录身份")
def get_me(user: SessionInfo = Depends(get_current_user)) -> SessionInfo:
    """刷新页面后恢复服务端身份，无需浏览器脚本读取 Cookie。"""
    return user


@router.post("/logout", status_code=204, dependencies=[Depends(get_current_user)], summary="退出当前会话")
def logout(request: Request, response: Response) -> None:
    """先撤销服务端会话，再清除当前浏览器的 Cookie。"""
    request.app.state.container.access.logout(request.cookies[SESSION_COOKIE])
    response.delete_cookie(SESSION_COOKIE, path="/api", httponly=True, secure=request.url.scheme == "https")


def get_admin(user: CurrentUser) -> SessionInfo:
    """管理入口独立授权，不从审批或财务角色推断管理权。"""
    require_permission(user, "system.manage")
    return user


@admin_router.post("/sessions/revoke", summary="撤销目标账号的全部有效会话")
def revoke_sessions(body: RevokeSessions, request: Request, admin: Annotated[SessionInfo, Depends(get_admin)]) -> RevokedSessions:
    """操作者取自当前会话，目标工号只用于定位被撤销的账号。"""
    count = request.app.state.container.storage.revoke_sessions(admin.employee_id, body.employee_id, int(time()))
    if count is None:
        raise HTTPException(404, "账号不存在")
    return RevokedSessions(revoked=count)
