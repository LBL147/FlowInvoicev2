"""会话接入层。登录签发同源 Cookie，受保护接口复用当前用户依赖。"""
from secrets import compare_digest
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError

from app.api.schemas import LoginRequest, SessionInfo
from app.shared.access import SESSION_SECONDS

router = APIRouter(prefix="/api/auth", tags=["账号与会话"])
SESSION_COOKIE = "flowinvoice_session"


async def handle_validation_error(request: Request, exc: RequestValidationError) -> Response:
    """只隐藏登录校验失败的原始输入，保留其他接口的既有错误结构。"""
    # 作用：缺少字段等错误可能将整个请求体带入 FastAPI 默认 422 响应。
    if request.scope.get("endpoint") is login:
        exc = RequestValidationError([{"type": "value_error", "loc": ["body"], "msg": "登录参数无效"}])
    return await request_validation_exception_handler(request, exc)


def get_current_user(
    request: Request, response: Response, x_csrf_token: str | None = Header(default=None),
) -> SessionInfo:
    """从服务端恢复身份，所有使用该依赖的写请求必须通过本会话 CSRF 校验。"""
    token = request.cookies.get(SESSION_COOKIE)
    identity = request.app.state.container.access.get_identity(token) if token else None
    if not identity:
        raise HTTPException(401, "请重新登录")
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


@router.post("/login", summary="登录预置账号")
def login(body: LoginRequest, request: Request, response: Response) -> SessionInfo:
    """登录前尚无 CSRF 令牌，仅允许 JSON 请求并拒绝浏览器跨源提交。"""
    if request.headers.get("sec-fetch-site", "same-origin") not in {"same-origin", "none"}:
        raise HTTPException(403, "禁止跨源登录")
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "请使用 application/json")
    access = request.app.state.container.access
    token = access.login(body.username, body.password.get_secret_value())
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
