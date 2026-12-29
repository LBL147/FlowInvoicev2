"""单据详情内的只读助手。每次提问重新鉴权、取数，问答不落库。"""
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from app.adapters.llm import LlmUnavailableError
from app.api.auth import CurrentUser, check_business_session
from app.api.service import visible_detail
from app.shared.assistant import explain

router = APIRouter(prefix="/api/assistant", tags=["单据助手"], dependencies=[Depends(check_business_session)])


class Ask(BaseModel):
    """只接受本次查询条件，不接收来自页面的金额、权限或历史上下文。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: str = Field(min_length=1, max_length=128)
    question: str = Field(min_length=1, max_length=240)
    intent: str | None = Field(None, max_length=32)


@router.post("/ask")
async def ask(body: Ask, request: Request, user: CurrentUser):
    """鉴权并获取当前单据快照之后，才允许独立助手客户端润色。"""
    container = request.app.state.container
    detail = await run_in_threadpool(visible_detail, container, body.request_id, user)
    reply = explain(detail, body.question, body.intent, container.policies, container.policy_rag)
    result = reply.result()
    tool = getattr(request.app.state, "assistant_tool", None)
    if tool and reply.topic:
        # 作用：代号只在本次答复内有效，禁止向模型发送真实单号和用户输入。
        refs = [f"{c['kind']}{i}" for i, c in enumerate(reply.citations, 1)]
        stats = {"calls": 0}
        result["usage"] = stats
        try:
            answer = await tool.phrase_answer(reply.topic, reply.parts, refs, stats)
        except LlmUnavailableError as exc:
            result["fallback_reason"] = str(exc)
        else:
            result.update(answer=answer, mode="llm")
    return result
