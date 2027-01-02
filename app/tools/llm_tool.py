"""审核只读调查与助手表达。模型输出只可引用服务端提供的选项。"""
import asyncio
import json

from app.adapters.llm import LLMClient, LlmUnavailableError, ModelRun, strict_json
from app.tools.review import ReviewDenied, review_scope, tool_messages


class LlmTool:
    """调用受控模型并在本地展开已验证的结果。"""

    def __init__(self, client: LLMClient):
        self._client = client

    async def phrase_answer(self, topic: str, lines: list[tuple[str, dict]], refs: list[str], stats: dict) -> str:
        """让模型用不可改写的事实标记组句，校验全部标记和引用后才在本地展开。"""
        system = (
            '组织中文答复，优先回答问题，再解释。只输出JSON。answer是按表达顺序排列的句子数组，'
            '每句写成[衔接词,事实编号]。衔接词只选空字符串、其中、另外、目前、同时、具体来说。'
            '每个编号用且只用一次。refs照抄引用数组。示例{"answer":[["目前",2],["",1]],"refs":["ticket1"]}'
        )
        facts = dict(enumerate((text for text, _ in lines), 1))
        user = json.dumps({"问题": topic, "事实": dict(enumerate((fact for _, fact in lines), 1)),
                           "引用": refs}, ensure_ascii=False)
        try:
            # 作用：单轮即止，覆盖连接、读取和分块慢响应的总耗时。
            result = await asyncio.wait_for(self._client.assistant_completion(system, user, stats), 7.6)
        except asyncio.TimeoutError:
            raise LlmUnavailableError("模型超时") from None
        if not isinstance(result, dict) or set(result) != {"answer", "refs"} or not isinstance(result["answer"], list):
            raise LlmUnavailableError("模型输出无效")
        if result["refs"] != refs:
            raise LlmUnavailableError("引用不符")
        # 业务：模型只能安排事实和衔接，拒绝未授权文字、遗漏、重复或越界编号。
        sentences = []
        for sentence in result["answer"]:
            if not isinstance(sentence, list) or len(sentence) != 2:
                raise LlmUnavailableError("模型输出无效")
            link, number = sentence
            if (link not in ("", "目前", "其中", "另外", "同时", "具体来说")
                    or type(number) is not int or number not in facts):
                raise LlmUnavailableError("事实不符")
            sentences.append((link + "，" if link else "") + facts.pop(number))
        if facts:
            raise LlmUnavailableError("事实不符")
        return "。".join(sentences) + "。"

    async def analyze_finance(self, topic: str, lines: list[tuple[str, dict]], actions: list[str]) -> str:
        """DeepSeek 从本地已核实的事实中选重点、排顺序并匹配核查建议。"""
        prompt = (
            '你是财务复核助手。根据主题优先解释重要异常、环比变化及待办，'
            '按重要性排列全部事实编号，并选出最相关的一项建议。'
            '仅返回 JSON，如 {"order":[2,1,3],"action":1}，编号从1开始，禁止遗漏或重复。'
        )
        payload = json.dumps({"主题": topic, "事实": dict(enumerate((fact for _, fact in lines), 1)),
                              "建议": dict(enumerate(actions, 1))}, ensure_ascii=False)
        try:
            plan = await asyncio.wait_for(self._client.assistant_completion(prompt, payload, {}), 7.6)
        except asyncio.TimeoutError:
            raise LlmUnavailableError("模型超时") from None
        if not isinstance(plan, dict) or set(plan) != {"order", "action"}:
            raise LlmUnavailableError("模型输出无效")
        order, action = plan["order"], plan["action"]
        if (not isinstance(order, list) or not all(type(i) is int for i in order)
                or sorted(order) != list(range(1, len(lines) + 1))
                or type(action) is not int or not 1 <= action <= len(actions)):
            raise LlmUnavailableError("分析依据不完整")
        # 金额与建议均在本地展开，模型输出不能增加或删除事实。
        return "。".join([*(lines[i - 1][0] for i in order), actions[action - 1]]) + "。"

    async def agentic_summary(self, state: dict) -> dict:
        """仅返回本单待关注的规则引用或固定原因码。结果不写业务图。"""
        system = (
            '按需查询本单只读标准。最终只返回 JSON {"focus":[]}，'
            'focus 为需要复核的检查项数组，只能原样选择 checks 中的对象，不得重复。'
        )
        run = ModelRun()
        seen = {}
        try:
            bindings, tools = review_scope(state)
            checks = [args for args, _ in bindings["search_policy"]]
            if not checks:
                return {"reason": "no_checks"}
            messages = [{"role": "user", "content": json.dumps({"checks": checks})}]
            while True:
                msg = await self._client.complete_message(system, messages, tools=tools, run=run)
                run.remaining()
                calls = msg.get("tool_calls")
                if msg.get("function_call") or msg.get("role", "assistant") != "assistant":
                    return {"reason": "invalid_reply"}
                if calls is not None and calls != []:
                    messages.extend(tool_messages(calls, bindings, seen, run))
                    continue
                answer = strict_json(msg["content"])
                if not isinstance(answer, dict) or set(answer) != {"focus"} or not isinstance(answer["focus"], list):
                    return {"reason": "invalid_reply"}
                # 作用：逐项消耗本次允许的组合，仅返回本地对象。
                focus = []
                for item in answer["focus"]:
                    focus.append(checks.pop(checks.index(item)))
                return {"focus": focus}
        except ReviewDenied as exc:
            return {"reason": exc.args[0]}
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            return {"reason": "invalid_reply"}
        except (TimeoutError, LlmUnavailableError):
            return {"reason": "unavailable"}
