"""会话接入层。登录签发同源 Cookie，受保护接口复用当前用户依赖。"""
from secrets import compare_digest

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
