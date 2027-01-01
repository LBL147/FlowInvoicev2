# app/api/reimburse.py —— 报销提交 / 审批决策 / 出纳打款 / 状态查询
# 业务：报销端上传提交、审核端/领导端决策、出纳端打款、状态查询；不含业务判断（判断在图里）
import json
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse, Response

from app.api.auth import CurrentUser, check_business_session, require_permission
from app.api.schemas import DecideRequest, Inbox, PayRequest, RequestDetail, RequestSummary, SubmissionStatus
from app.api.service import (
    _live_state, _submission_status, decide, pay, personal_inbox, request_view, retry_submission,
    start_reimbursement, visible_detail,
)
from app.container import Container
from app.core.config import ALLOWED_UPLOAD_EXTENSIONS, ASYNC_ENABLED, MAX_UPLOAD_BYTES
from app.core.ids import new_request_id
from app.core.uploader import UploadValidationError
from app.shared.access import allowed_actions, can_read_original, can_read_request
from app.shared.policies.errors import OcrFailedError
from app.tools.ocr_tool import review_fields

router = APIRouter(prefix="/api", tags=["报销"], dependencies=[Depends(check_business_session)])

# 原件预览/下载：按扩展名定媒体类型（图片/PDF 内联预览，其余浏览器按下载处理）
# 业务：发票源文件权威副本在对象存储（docs/06 §5），预览/下载从对象存储取，不依赖本地临时缓存
_CONTENT_TYPES = {
    ".pdf": "application/pdf",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".bmp": "image/bmp",
    ".webp": "image/webp",
    ".xml": "application/xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".ofd": "application/vnd.ofd",
}

# 作用：#A 一报销单（request_id）可容纳的最大票数（前端同限；超限 400）
MAX_BATCH_FILES = 10


def _check_links(container: Container, user: CurrentUser, meta: dict) -> None:
    """上传落盘前和旧任务重新投递前，检查原单和预算关联。"""
    if parent_id := meta.get("parent_request_id"):
        require_permission(user, "reimburse.resubmit")
        try:
            container.access.check_parent(user, parent_id)
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    # 业务：直报不挂预算，日期有效性仍由图根据实际票面判断。
    if meta.get("mode") != "direct" and meta.get("app_id"):
        if not container.advances.get_for_employee(meta["app_id"], user.employee_id, meta.get("direction", "")):
            raise HTTPException(404, "事前申请不存在")


def _visible_submission(container: Container, user: CurrentUser, request_id: str) -> dict:
    """查询和重试共用归属检查，在读取状态或失败原因之前隐藏他人任务。"""
    row = container.storage.get_submission(request_id)
    if not row or not container.access.can_read_submission(user, row):
        raise HTTPException(404, "异步提交任务不存在")
    return row


def _container(request: Request) -> Container:
    # 作用：从 app.state 取装配好的容器
    return request.app.state.container


def _submit_uploads(container, uploads: list[UploadFile], meta: dict) -> list[dict]:  # 纯助手：非路由
    """逐个上传文件 → 对象存储持久化 + 解析为标准输入 DTO 列表（每元素 = 单张票的上传 meta）"""
    inputs = []
    for uf in uploads:
        # 作用：仅保留展示名，避免浏览器上传路径进入原件键、消息和证据。
        filename = Path((uf.filename or "").replace("\\", "/")).name
        parsed = container.uploader.save_and_parse(uf.file, filename, **meta)
        item = parsed.to_dict()
        # 作用：把原始文件名透传给批引擎（被拒票展示名用；DTO 无此字段，挂在自由 dict 上）
        item["file_name"] = filename
        inputs.append(item)
    return inputs


@router.post("/reimburse/recognize", summary="核对本次上传的票面，不保存、不入池")
def recognize_upload(request: Request, user: CurrentUser, file: UploadFile):
    """只识别本次请求的上传内容，不接受文件地址或历史单号。"""
    require_permission(user, "reimburse.submit")
    if Path(file.filename or "").suffix.lower() not in ALLOWED_UPLOAD_EXTENSIONS:
        raise HTTPException(400, "不支持的文件类型，请重新上传")
    raw = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(400, "文件过大，请压缩后重新上传")
    try:
        data = _container(request).ocr.extract_bytes(raw)
    except OcrFailedError as exc:
        raise HTTPException(422, str(exc)) from exc
    return JSONResponse({"fields": review_fields(data), "required": data["method"] == "ocr"},
                        headers={"Cache-Control": "no-store"})


@router.post(
    "/reimburse",
    response_model=RequestDetail,
    responses={202: {"model": SubmissionStatus, "description": "异步模式（FLOWINVOICE_ASYNC=1）：提交受理，worker 处理中，前端轮询任务状态"}},
    summary="提交报销（报销端 · 第一步）",
    description="""
报销人上传发票，启动 Agent 自动闭环。

**Agent 自动完成**：识别票面 → 模拟验真与活动票号查重 → 匹配事前申请 → 合规检查（引用 RAG 制度依据）→ 生成审批链 → 生成审核总结 → 通知审核人员，然后**挂起等待人工复核**。

**入参**：上传发票文件 + 申报金额 + 报销模式 + 关联出差申请（可空，自动匹配）等表单；`direction` 为系统内部费用类型组路由键（当前固定 `travel`=差旅费用组，用户端不选择，多组并存后由系统按票据归类）。

**报销模式**（`mode`）：默认 `advance`=关联事前申请（差旅行程票挂到已批出差申请、占用预算池）；选 `direct`=直接报销（未做事前申请，凭票直报、不进预算池）。

**返回**：入审时返回 `request_id`、`current_step=review` 和实际 `approval_chain`。缺少直属上级或申请人自批时，返回 `returned` 与补正建议，释放本单票号。

**异步模式**：启用 `FLOWINVOICE_ASYNC=1` 后提交返回 `202` + 任务状态（pending），实际处理在 Celery worker 中进行。

> 演示请从本批 tickets 目录选择模拟票，显式关联本批 1,800.00 元申请。
""",
)
def submit_reimburse(
    request: Request,
    user: CurrentUser,
    file: UploadFile | None = File(None, description="单张发票文件（与 files 二选一；兼容单票调用/旧客户端）"),
    files: list[UploadFile] | None = File(None, description="#A 批量发票（1..10 张，与 file 二选一）"),
    direction: str = Form("travel", description="费用类型组（内部路由键；当前仅差旅 travel=个人报销首个实例）"),
    purpose: str = Form("", description="报销事由"),
    declared_amount: float = Form(0.0, description="申报金额（税前）；单票=该票申报额；多票留 0 按票面申报（与票面比对见风险标记）"),
    payment_method: str = Form("personal", description="personal=个人垫付/corporate=对公付款"),
    mode: str = Form("advance", description="报销模式：advance=关联事前申请（默认）/ direct=直接报销（不关联，不进预算池）"),
    app_id: str = Form("", description="关联事前申请单号（advance 模式可空自动匹配；direct 模式忽略）"),
    parent_request_id: str = Form("", description="退回重提留痕：原报销单号（该单须已退回/作废）"),
    ocr_reviews: str = Form("", description="按上传顺序逐票核对的四字段 JSON，仅与原件重识别结果比较"),
):
    """报销端：上传发票（1..10 张）→ 启动 Agent 闭环（返回首个挂起点，等待审核人员复核）"""
    require_permission(user, "reimburse.submit")
    container = _container(request)
    # 作用：兼容两种调用面（file 单票 / files 多票）；两者皆空 → 400
    uploads = files or ([file] if file is not None else [])
    if not uploads:
        raise HTTPException(status_code=400, detail="请至少上传一张发票文件")
    if len(uploads) > MAX_BATCH_FILES:
        raise HTTPException(status_code=400, detail=f"单次最多提交 {MAX_BATCH_FILES} 张发票，实际 {len(uploads)} 张")
    try:
        if len(ocr_reviews) > 16384:
            raise ValueError
        reviews = json.loads(ocr_reviews) if ocr_reviews else [None] * len(uploads)
        if not isinstance(reviews, list) or len(reviews) != len(uploads) or any(
            item is not None and (not isinstance(item, dict) or set(item) != {"invoice_no", "date", "invoice_type", "amount"} or
                                  any(not isinstance(v, str) or len(v) > 128 for v in item.values()))
            for item in reviews
        ):
            raise ValueError
    except (ValueError, RecursionError):
        raise HTTPException(400, "核对信息与票据不匹配，请重新核对")
    # 作用：多票批不做逐票申报额比对（用户按票面申报），declared 只对单票调用面生效（差异比对仍逐票）
    meta = {
        "direction": direction,
        "purpose": purpose,
        "payment_method": payment_method,
        # 业务：整批共用会话工号，同步图和异步任务快照走同一份输入。
        "employee_id": user.employee_id,
        "mode": mode,
        "app_id": "" if mode == "direct" else app_id,
        "parent_request_id": parent_request_id,
        "declared_amount": declared_amount if len(uploads) == 1 else 0.0,
    }
    _check_links(container, user, meta)
    # 作用：上传解析为统一 DTO 列表（跨业务复用），再注入图；文件类型/大小非法 → 400（#65）
    try:
        invoice_inputs = _submit_uploads(container, uploads, meta)
        for item, review in zip(invoice_inputs, reviews):
            if review:
                item["ocr_review"] = review
    except UploadValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    request_id = new_request_id()
    result = start_reimbursement(container, invoice_inputs, request_id)
    # 作用：异步模式提交即返回 202 + 任务状态（worker 处理中，前端轮询 #53）；
    #       同步模式返回完整详情（历史行为不变）；入队失败降级同步时仍 202，任务行已对齐实际结果
    if ASYNC_ENABLED:
        return JSONResponse(status_code=202, content=result, headers={"Cache-Control": "no-store"})
    return request_view(container, result, user)


@router.get(
    "/submissions/{request_id}",
    response_model=SubmissionStatus,
    summary="查询异步提交任务状态（提交后轮询用）",
    description="""
异步模式（`FLOWINVOICE_ASYNC=1`）下 `POST /api/reimburse` 返回 `202` + pending 任务凭证，
前端用本接口轮询任务状态：`pending`（排队中）→ `processing`（处理中）→ `succeeded`（已完成，
单据已写入，可再查 `/api/requests/{request_id}`）或 `failed`（重试耗尽，附失败原因）。

同步模式（默认）提交即返回完整详情，不会产生任务行 → 本接口 404。
""",
)
def get_submission_status(request: Request, request_id: str, user: CurrentUser):
    """任务状态查询：pending/processing/succeeded/failed + 重试次数 + 失败原因（供前端轮询/展示）"""
    container = _container(request)
    sub = _visible_submission(container, user, request_id)
    return SubmissionStatus(**_submission_status(sub))


@router.get(
    "/submissions",
    response_model=list[SubmissionStatus],
    summary="异步提交任务列表（报销端可见，可按申报人/状态过滤）",
    description="""
异步模式任务列表——报销端"我的单据"展示**处理失败的任务**用（失败任务不产生报销单，
只有这里能看见，可重试）。

- `employee_id`：仅可收窄本人任务范围，其他员工返回空列表
- `status`：`pending` / `processing` / `succeeded` / `failed`

同步模式提交不产生任务行 → 列表为空。
""",
)
def list_submission_status(
    request: Request,
    user: CurrentUser,
    employee_id: str | None = None,
    status: str | None = None,
):
    """仅返回快照属于本人且与已有主单一致的任务。"""
    container = _container(request)
    if employee_id and employee_id != user.employee_id:
        return []
    return [
        _submission_status(row) for row in container.storage.list_submissions(status=status)
        if container.access.can_read_submission(user, row)
    ]


@router.post(
    "/submissions/{request_id}/retry",
    response_model=SubmissionStatus,
    summary="重试失败的异步提交任务（报销端）",
    description="""
把 `failed` 的任务复位为 `pending` 并重新投递执行（报销人修正输入后可重试，无需整单重传；
broker 不可达时降级同步直跑）。

- 仅 `failed` 可重试：`pending/processing` 是进行中，`succeeded` 已完成 → 400
- 重试成功后前端继续轮询（pending → succeeded），单据在 `succeeded` 后查询详情
""",
)
def retry_failed_submission(request: Request, request_id: str, user: CurrentUser):
    """失败任务重试入口：仅 failed → pending 重新投递"""
    require_permission(user, "reimburse.submit")
    container = _container(request)
    sub = _visible_submission(container, user, request_id)
    snapshot = sub["snapshot"]
    # 业务：首票可能拒收，后续匹配会读取第一张入审票的关联，旧任务需逐张复核。
    for item in snapshot if isinstance(snapshot, list) else [snapshot]:
        _check_links(container, user, item)
    try:
        result = retry_submission(container, sub)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return SubmissionStatus(**result)


@router.post(
    "/requests/{request_id}/decide",
    response_model=RequestDetail,
    summary="审批决策（审核端 / 领导端）",
    description="""
恢复挂起的人工审批并提交决策。**允许的动作随当前步骤自动校验**（防止越权；判定读图实时状态，
双写落后不会放行错步/离场角色）：

| 当前步骤 | 可用动作 | 结果 |
|---|---|---|
| `review`（审核人员复核） | `approve` | 有效金额低于 2,000 元直接批准，达到 2,000 元转总经理终审并发送模拟邮件 |
| `review`（审核人员复核） | `return` | 退回 → 报销单 `returned`，通知报销人修改重提 |
| `leader_decision`（领导决策） | `approve` | 最终批准 → 单据 `approved`，通知财务出纳付款 |
| `leader_decision`（领导决策） | `void` | 作废 → 单据 `voided`，通知全部审批链角色 |

合规检查有未通过项时，两级批准都必须填写审批意见（特批理由），空白返回 400。未登录 401，无权执行 403，不可见单据 404。

**幂等**：单据已终态且本次决策与已记录完全一致（双击 / 客户端重试）→ 直接返回当前状态，不二次推进、不重发通知。

**入参**：`action`（approve / return / void）、`comment`（意见，退回/作废时填原因）。决策人由登录会话确定。

**返回**：决策后的最新状态（步骤推进 / 终态 + 通知留痕）。
""",
)
def decide_request(
    request: Request,
    request_id: str,
    body: DecideRequest,
    user: CurrentUser,
):
    """审批决策：审核人员 approve/return；领导 approve/void（实时态校验收敛在 service.decide）"""
    require_permission(user, "review.decide", "leader.decide")
    container = _container(request)
    try:
        result = decide(container, request_id, body.action, body.comment, user)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return request_view(container, result, user)


@router.post(
    "/requests/{request_id}/pay",
    response_model=RequestDetail,
    summary="确认模拟付款（出纳端 · 审批通过后）",
    description="""
出纳在**审批通过（`approved`）**后确认模拟付款，单据转为 `paid` 并通知报销人。重复确认返回 403，不重复记账。

**业务边界**：审批≠支付——审批链角色只批准不碰钱；打款是财务域动作，仅出纳（角色"财务"）可执行，越权 → 403。

**入参**：`comment`（打款备注，如转账流水号）。出纳工号由登录会话确定。

**返回**：打款后的最新状态（`status=paid` + `payment` 打款记录 + 站内通知留痕）。
""",
)
def pay_request(
    request: Request,
    request_id: str,
    body: PayRequest,
    user: CurrentUser,
):
    """出纳打款：approved → paid（校验单据存在/状态，仅限出纳角色）"""
    require_permission(user, "payment.confirm")
    container = _container(request)
    try:
        result = pay(container, request_id, body.comment, user)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    return request_view(container, result, user)


@router.get(
    "/requests/{request_id}",
    response_model=RequestDetail,
    summary="查询报销单详情",
    description="""
查看授权报销单的流程、审核总结、合规检查结果和审批链，仅返回本人的通知及邮件。

报销端刷新"我的单据"、审核端加载复核页都用它。`paused=true` 表示当前正等着某个人操作。
""",
)
def get_request_detail(request: Request, request_id: str, user: CurrentUser):
    """按登录身份投影单据及其可见留痕。"""
    return visible_detail(_container(request), request_id, user)


def _allowed_original_keys(state: dict) -> set[str]:
    """本单允许查看原件的 object_key 集（#93 对象存储取用接线：只放行属于本单的票）

    来源：state 的 tickets[]（被接受并入审）+ rejected[]（被拒不入池）+ invoice_input
    （老单票兼容镜像）里每张票 invoice_input.object_key——uploader 与 file_path 同 key 落对象存储。
    """
    keys: set[str] = set()
    for holder in [state.get("invoice_input")]:
        if holder and holder.get("object_key"):
            keys.add(holder["object_key"])
    for arr in ["tickets", "rejected"]:
        for item in state.get(arr) or []:
            inv = item.get("invoice_input") if isinstance(item, dict) else None
            if inv and inv.get("object_key"):
                keys.add(inv["object_key"])
    return keys


@router.get(
    "/requests/{request_id}/originals/{object_key}",
    summary="查看/下载发票原件（对象存储取用，#93）",
    description="""
按票据的 `object_key` 取发票原件字节返回（源文件权威副本在对象存储，本地临时缓存不可依赖）。

**权限边界**：须可见本单、有 originals.read 且原件键属于本单，校验失败统一 404。
图片/PDF 按媒体类型内联预览（浏览器新标签直接打开），其余类型浏览器按下载处理（保留原文件名）。

报销端查看自己的原件、审核端/领导端复核 Agent 结论时核对票面用。
""",
)
def get_original(request: Request, request_id: str, object_key: str, user: CurrentUser):
    """发票原件字节（从对象存储取，不做本地缓存依赖；key 属本单才放行）"""
    container = _container(request)
    state = container.access.get_visible_request(
        user, request_id, resolve=lambda row: _live_state(container, request_id, row),
    )
    # 作用：短路顺序保证不可见或无原件权时不枚举键、不访问对象存储。
    if not state or not can_read_original(user, state) or object_key not in _allowed_original_keys(state):
        raise HTTPException(404, "发票原件不存在")
    try:
        content = container.object_storage.get(object_key)
    except Exception:  # 作用：对象缺失或不可达时不暴露存储路径。
        raise HTTPException(404, "发票原件不存在") from None
    # 媒体类型按扩展名；object_key = {时间戳}_{原文件名}（uploader），去掉时间戳前缀还原展示名
    name = object_key.split("_", 1)[-1]
    ext = Path(object_key).suffix.lower()
    media_type = _CONTENT_TYPES.get(ext, "application/octet-stream")
    return Response(
        content=content,
        media_type=media_type,
        headers={
            "Cache-Control": "no-store",
            # 作用：只传 RFC 5987 编码后的原名，避免响应头再次写入中文导致 Latin-1 编码失败。
            "Content-Disposition": f"inline; filename*=UTF-8''{quote(name, safe='')}"
        },
    )


@router.get(
    "/requests",
    response_model=list[RequestSummary],
    summary="报销单列表",
    description="""
报销单列表仅含本人、当前指派、本人已处理或出纳授权的待付与已付单。状态、申报人和待办审批人筛选只能缩小范围。

- `employee_id`：只看某申报人的单据（报销端"我的单据"）
- `approver_id`：只看当前步骤待该人审批的单据（审核端/领导端"待办"；review 步=链首审批人，leader_decision 步=链尾决策人）

报销端"我的单据"、审核端"待办"、管理端驾驶舱的数据源。
""",
)
def list_requests(
    request: Request,
    user: CurrentUser,
    status: str | None = None,
    employee_id: str | None = None,
    approver_id: str | None = None,
):
    """报销单列表（可按状态/申报人/待办审批人过滤；#70 数据隔离）"""
    container = _container(request)

    return container.storage.list_requests(
        status, employee_id=employee_id, approver_id=approver_id,
        resolve=lambda row: _live_state(container, row["request_id"], row),
        visible=lambda state: can_read_request(user, state),
        actions=lambda state: allowed_actions(user, state, container.users),
    )


@router.get("/messages", response_model=Inbox)
def messages(request: Request, user: CurrentUser, page: int = Query(1, ge=0, le=1000000)):
    """收件人取自会话。第 0 页供铃铛轮询使用。"""
    return personal_inbox(request.app.state.container, user, page)


@router.post("/messages/{message_id}/read", status_code=204)
def mark_read(message_id: str, request: Request, user: CurrentUser):
    """本人重复标记幂等，越权和不存在返回相同结果。"""
    if not request.app.state.container.storage.read_message(user.employee_id, user.permissions, message_id):
        raise HTTPException(404, "消息不存在")
