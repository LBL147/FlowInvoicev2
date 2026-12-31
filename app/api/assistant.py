"""单据与财务只读助手。每次提问重新鉴权、取数，问答不落库。"""
import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from app.adapters.llm import LlmUnavailableError
from app.api.auth import CurrentUser, check_business_session, require_permission
from app.api.service import _live_state, visible_detail
from app.shared.assistant import Explanation, explain
from app.shared.finance_chat import company_report, question_month, risk_analysis, scoped_report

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
            answer = await tool.phrase_answer(reply.topic, reply.parts, refs, stats)
        except LlmUnavailableError as exc:
            result["fallback_reason"] = str(exc)
        else:
            result.update(answer=answer, mode="llm")
    return result


class FinanceAsk(BaseModel):
    """范围必须显式选择，不能通过问句切换到更高权限。"""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=240)
    scope: Literal["company", "mine", "todo", "request"]
    request_id: str | None = Field(None, min_length=1, max_length=100)
    month: str | None = Field(None, pattern=r"^[1-9][0-9]{3}-(0[1-9]|1[0-2])$")
    online: bool = False


@router.get("/capabilities")
def capabilities(request: Request, user: CurrentUser):
    """只公布服务开关，不返回密钥或连接配置。"""
    return {"online": bool(getattr(request.app.state, "assistant_tool", None))}


def finance_facts(body, container, user):
    """先验证身份并生成离线答案，外部模型不参与权限、计算或执行。"""
    q = body.question
    if body.scope == "request":
        if not body.request_id:
            raise HTTPException(422, "请选择一张报销单")
        data = visible_detail(container, body.request_id, user)
        if re.search("异常|风险|补正|需要核对|超标原因", q):
            return risk_analysis(data, container.policies, container.policy_rag)
        return explain(data, q, None, container.policies, container.policy_rag)
    if body.request_id:
        raise HTTPException(422, "仅在单据模式下传入单号")
    require_permission(user, {"company": "dashboard.overview", "mine": "requests.own",
                              "todo": "requests.assigned"}[body.scope])
    if re.search("帮我批准|代我批准|执行付款|帮我付款|删除|密码|密钥", q):
        return Explanation("", ["助手只读，无法代为审批、付款或修改数据"])
    if re.search("部门|排行|季度|去年|上周|本周|今年|年度|全年|退回|作废|明细|原件", q):
        return Explanation("", ["当前支持月度付款、在审与待付汇总。请在业务页面查看其他维度"])
    if not re.search("审批|批注|付款|已付|待付|未付|没付|到账|打款|报销|在审|待办|报告|月报|支出|费用|风险|异常|超标|环比|分类|占比|财务", q):
        return Explanation("", ["请询问报销金额、待办、月报或风险。要查某一笔，请先选择单据"])
    if body.scope != "company" and re.search("全公司|公司|所有员工", q):
        return Explanation("", ["当前范围不包含公司汇总"])
    month = question_month(q, body.month)
    states = (_live_state(container, row["request_id"], row) for row in container.storage.dashboard_states())
    if body.scope == "company":
        return company_report(states, user, month, q)
    return scoped_report(states, user, month, q, body.scope == "mine")


@router.post("/finance")
async def finance(body: FinanceAsk, request: Request, user: CurrentUser):
    """可选在线分析，仅提交服务端汇总的事实和通用核对建议。"""
    reply = await run_in_threadpool(finance_facts, body, request.app.state.container, user)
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
        answer = await tool.analyze_finance(reply.topic, reply.parts, actions[body.scope])
    except LlmUnavailableError as exc:
        result["fallback_reason"] = str(exc)
    else:
        result.update(mode="llm", answer=answer)
    return result
