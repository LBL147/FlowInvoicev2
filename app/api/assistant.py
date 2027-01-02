"""只读助手。财务会话只留本人查询条件，不保存答案、证据或模型输入。"""
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from app.adapters.llm import LlmUnavailableError
from app.api.auth import SESSION_COOKIE, CurrentUser, check_business_session, require_permission
from app.api.service import _live_state, visible_detail
from app.shared.assistant import Explanation, explain
from app.shared.finance_chat import SCOPE_PERMISSIONS, TURN_LIMIT, answer_turn, resolve_turn

router = APIRouter(prefix="/api/assistant", tags=["财务助手"], dependencies=[Depends(check_business_session)])


class Ask(BaseModel):
    """只接受本次查询条件，不接收来自页面的金额、权限或历史上下文。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: str = Field(min_length=1, max_length=128)
    question: str = Field(min_length=1, max_length=240)
    intent: str | None = Field(None, max_length=32)
    online: bool = True


@router.post("/ask")
async def ask(body: Ask, request: Request, user: CurrentUser):
    """鉴权并获取当前单据快照之后，才允许独立助手客户端润色。"""
    container = request.app.state.container
    detail = await run_in_threadpool(visible_detail, container, body.request_id, user)
    reply = explain(detail, body.question, body.intent, container.policies, container.policy_rag)
    result = reply.result()
    tool = getattr(request.app.state, "assistant_tool", None)
    if body.online and tool and reply.topic:
        # 作用：代号只在本次答复内有效，禁止向模型发送真实单号和用户输入。
        refs = [f"{c['kind']}{i}" for i, c in enumerate(reply.citations, 1)]
        stats = {"calls": 0}
        result["usage"] = stats
        try:
            answer = await tool.phrase_answer(reply.topic, reply.lines, refs, stats)
        except LlmUnavailableError as exc:
            result["fallback_reason"] = str(exc)
        else:
            result.update(answer=answer, mode="llm")
    return result


class FinanceAsk(BaseModel):
    """范围必须显式选择，不能通过问句切换到更高权限。"""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=240)
    scope: Literal["company", "mine", "todo", "request"] | None = None
    chat_id: str | None = Field(None, pattern=r"^[0-9a-f]{32}$")
    revision: int | None = Field(None, ge=1)
    request_id: str | None = Field(None, min_length=1, max_length=100)
    month: str | None = Field(None, pattern=r"^[1-9][0-9]{3}-(0[1-9]|1[0-2])$")
    online: bool = False


@router.get("/capabilities")
def capabilities(request: Request, user: CurrentUser):
    """只公布服务开关，不返回密钥或连接配置。"""
    return {"online": bool(getattr(request.app.state, "assistant_tool", None))}


def load_chat(container, user, chat_id):
    """账号隔离在查询条件中完成。对本人旧会话仍须按当前权限重新授权。"""
    chat = container.storage.get_chat(user.employee_id, chat_id)
    if not chat:
        raise HTTPException(404, "对话不存在")
    return chat


def authorized_data(container, user, chat):
    """单据读取按原单投影，汇总读取只在范围授权后进行。"""
    if chat["scope"] == "request":
        return [], visible_detail(container, chat["request_id"], user)
    require_permission(user, SCOPE_PERMISSIONS[chat["scope"]])
    return [_live_state(container, row["request_id"], row) for row in container.storage.dashboard_states()], None


@router.get("/conversations")
def conversations(request: Request, user: CurrentUser):
    """目录的标题、单号也受保护，不能仅在点开时鉴权。"""
    container = request.app.state.container
    visible = []
    for row in container.storage.list_chats(user.employee_id):
        if row["scope"] == "request":
            if not container.access.get_visible_request(
                user, row["request_id"], resolve=lambda state: _live_state(container, state["request_id"], state),
            ):
                continue
        elif SCOPE_PERMISSIONS[row["scope"]] not in user.permissions:
            continue
        visible.append(row)
    return visible


@router.get("/conversations/{chat_id}")
def conversation(chat_id: str, request: Request, user: CurrentUser):
    """回看按原账期重算，复用一份实时数据，不重放在线调用。"""
    container = request.app.state.container
    chat = load_chat(container, user, chat_id)
    states, detail = authorized_data(container, user, chat)
    turns = []
    for turn in chat["turns"]:
        reply = answer_turn(chat, turn, user, states, detail, container.policies, container.policy_rag)
        turns.append({"question": turn["question"], "asked_at": turn["asked_at"], "reply": reply.result()})
    return {**chat, "month": chat["turns"][-1]["month"], "turns": turns}


@router.delete("/conversations/{chat_id}", status_code=204)
def clear_conversation(chat_id: str, request: Request, user: CurrentUser) -> None:
    """只清除本人的单个对话，不返回旧内容。"""
    if not request.app.state.container.storage.clear_chat(user.employee_id, chat_id):
        raise HTTPException(404, "对话不存在")


def finance_facts(body, container, user):
    """续问只接受服务端会话中的范围及单号，避免把一张单的追问带到另一张单。"""
    if body.chat_id:
        chat = load_chat(container, user, body.chat_id)
        if ((body.scope and body.scope != chat["scope"]) or
                (body.request_id and body.request_id != chat["request_id"])):
            raise HTTPException(422, "切换范围或单据请新建对话")
        if body.revision is not None and body.revision != chat["revision"]:
            raise HTTPException(409, "对话已更新，请重新打开")
    else:
        if not body.scope or body.revision is not None:
            raise HTTPException(422, "新对话请指定查询范围")
        if (body.scope == "request") != bool(body.request_id):
            raise HTTPException(422, "请仅在单据模式下指定一张报销单")
        chat = {"chat_id": uuid4().hex, "scope": body.scope, "request_id": body.request_id,
                "revision": 0, "turns": []}
    states, detail = authorized_data(container, user, chat)
    turn = resolve_turn(chat["scope"], body.question, body.month, chat["turns"])
    reply = answer_turn(chat, turn, user, states, detail, container.policies, container.policy_rag)
    chat["turns"] = [*chat["turns"], turn][-TURN_LIMIT:]
    return chat, reply


async def analyze(body, request, scope, reply: Explanation):
    """可选在线分析，仅提交服务端汇总的事实和通用核对建议。"""
    result = reply.result()
    if not body.online or not reply.topic:
        return result
    tool = getattr(request.app.state, "assistant_tool", None)
    if not tool:
        return {**result, "fallback_reason": "服务端未启用在线助手"}
    if len(reply.parts) > 18:
        return {**result, "fallback_reason": "本单证据较多，已在本地完整列示"}
    actions = {
        "company": ["建议按付款月份核对费用分类合计", "建议分开核对待付余额与已付金额，避免重复计入"],
        "request": ["建议对照原单逐票核实", "建议结合审批记录复核本单状态"],
        "mine": ["可在我的报销中逐单核对处理进度", "请以出纳记录核对模拟付款情况"],
        "todo": ["请在审批中心查看待办明细", "处理前请核对票据与制度依据"],
    }
    try:
        answer = await tool.analyze_finance(reply.topic, reply.lines, actions[scope])
    except LlmUnavailableError as exc:
        result["fallback_reason"] = str(exc)
    else:
        result.update(mode="llm", answer=answer)
    return result


@router.post("/finance")
async def finance(body: FinanceAsk, request: Request, user: CurrentUser):
    """模型等待期间可能发生清空、撤权或注销，返回前再次核验。"""
    container = request.app.state.container
    chat, reply = await run_in_threadpool(finance_facts, body, container, user)
    result = await analyze(body, request, chat["scope"], reply)
    identity = await run_in_threadpool(container.access.get_identity, request.cookies[SESSION_COOKIE])
    if not identity:
        raise HTTPException(401, "请重新登录")
    if identity["permissions"] != user.permissions:
        raise HTTPException(403, "权限已变更，请重新打开对话")
    if chat["scope"] == "request" and body.online:
        await run_in_threadpool(visible_detail, container, chat["request_id"], user)
    if not await run_in_threadpool(container.storage.save_chat, user.employee_id, chat):
        raise HTTPException(409, "对话已更新或清空，请重新打开")
    turn = chat["turns"][-1]
    return {**result, "chat_id": chat["chat_id"], "revision": chat["revision"] + 1,
            "month": turn["month"], "asked_at": turn["asked_at"]}
