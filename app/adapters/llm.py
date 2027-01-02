# app/adapters/llm.py —— LLM 适配器（DeepSeek，OpenAI 兼容 Chat Completions）
# 业务：LLM 只做受限审核与助手表达，不碰钱与真伪的判定（docs/03 §3 混合决策 + docs/04 识别≠验真）。
#       无 key / 网络失败 / 返回异常 → 抛 LlmUnavailableError，调用方降级确定性路径，主流程不被打断。
#       可替换适配器：换 OpenAI/通义/Kimi 只改 base_url 与模型名（对应 docs/01 §6 依赖倒置）。
import asyncio
import json
import re
from time import monotonic
from uuid import uuid4
from functools import lru_cache

import httpx

from app.core import config
from app.core.config import LLM_API_KEY, LLM_BASE_URL, LLM_MODEL


class LlmUnavailableError(Exception):
    """LLM 不可用（无 key / 网络 / 接口错误 / 输出非 JSON）——调用方应降级到确定性路径"""


@lru_cache(maxsize=1)
def _assistant_tls():
    """缓存可信根证书，避免每次提问在事件循环内同步加载 Windows 证书库。"""
    return httpx.create_ssl_context(trust_env=False)


def _extract_json(content: str) -> dict:
    """容错解析 LLM 输出：直接 JSON / 包裹在 ```json 代码块 / 文本里嵌一段 JSON"""
    try:
        return json.loads(content)
    except json.JSONDecodeError:
        pass
    # 作用：模型偶发把 JSON 包在 ```json ... ``` 或前后缀里，取第一个 { ... } 完整段
    m = re.search(r"\{.*\}", content, re.DOTALL)
    if m:
        try:
            return json.loads(m.group(0))
        except json.JSONDecodeError:
            pass
    raise LlmUnavailableError("模型输出无效")


def strict_json(content: str):
    """拒绝重复键，避免工具参数和结构化回复在解析时被覆盖。"""
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError
        return result

    return json.loads(content, object_pairs_hook=unique)


class ModelRun:
    """一次调查共用的计数器与单调时钟，不能在下一轮重置预算。"""

    MAX_ROUNDS = 4
    MAX_TOOLS = 6
    MAX_SECONDS = 25
    MAX_TOOL_CHARS = 2048

    def __init__(self):
        self.id = uuid4().hex
        self.deadline = monotonic() + self.MAX_SECONDS
        self.rounds = self.tools = 0

    def remaining(self) -> float:
        """业务：模型等待和只读工具都计入同一总时限。"""
        seconds = self.deadline - monotonic()
        if seconds <= 0:
            raise TimeoutError
        return seconds

    def check_budget(self):
        """任一上限到达后都不能开始下一次模型或工具调用。"""
        self.remaining()
        if self.rounds >= self.MAX_ROUNDS or self.tools >= self.MAX_TOOLS:
            raise LlmUnavailableError("调查次数已达上限")


class LLMClient:
    """助手与审核共享计量和传输，模式绑定在服务端客户端上。"""

    def __init__(
        self,
        *,
        storage,
        api_key: str = LLM_API_KEY,
        model: str = LLM_MODEL,
        base_url: str = LLM_BASE_URL,
        mode: str = "assistant",
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        if mode not in ("assistant", "shadow", "assist"):
            raise ValueError("未知模型模式")
        self._storage = storage
        self._api_key = api_key.strip()
        self._model = model
        self._base_url = base_url.rstrip("/")
        self._mode = mode
        self._transport = transport

    def _payload(self, system: str, user: str, temperature: float) -> dict:
        """同步图节点与异步助手共用兼容接口的消息结构。"""
        return {"model": self._model, "temperature": temperature, "messages": [
            {"role": "system", "content": system}, {"role": "user", "content": user},
        ]}

    def _reserve(self, channel, run):
        """占额失败时禁止外发，调用方仍可返回确定性结果。"""
        if not self._api_key:
            raise LlmUnavailableError("未配置助手密钥" if self._mode == "assistant" else "未配置审核密钥")
        try:
            key = self._storage.reserve_model_call(
                channel, config.LLM_DAILY_CALLS, run_id=run.id, round_no=run.rounds,
                mode=self._mode, shadow_limit=config.LLM_SHADOW_DAILY_CALLS,
            )
        except Exception:
            raise LlmUnavailableError("模型计量不可用") from None
        if not key:
            raise LlmUnavailableError("今日模型额度已用尽")
        return key

    def _finish(self, key, start, outcome, stats):
        """用量写回失败时保留已占用记录，不重复请求。"""
        try:
            self._storage.finish_model_call(key, outcome, round((monotonic() - start) * 1000), stats)
        except Exception:
            raise LlmUnavailableError("模型计量不可用") from None

    def _choice(self, response, stats):
        """仅回显与服务端配置一致的型号，避免上游借元数据夹带文字。"""
        body = strict_json(response.content)
        if body.get("model") == self._model:
            stats["returned_model"] = self._model
        usage = body.get("usage")
        if isinstance(usage, dict):
            for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
                value = usage.get(key)
                if type(value) is int and 0 <= value < 2**31:
                    stats[key] = value
        choice = body["choices"][0]
        if not isinstance(choice["message"], dict):
            raise ValueError
        return choice

    async def assistant_completion(self, system: str, user: str, stats: dict) -> dict:
        """单据及财务助手沿用短请求和较低输出上限。"""
        payload = self._payload(system, user, 0)
        payload.update(response_format={"type": "json_object"}, thinking={"type": "disabled"}, max_tokens=384)
        return await self._request(payload, "assistant", ModelRun(), stats)

    async def _request(self, payload, channel, run, stats):
        """先检查整轮输入，再持久占额。所有传输共用超时、取消与用量回写。"""
        key = None
        outcome = "failed"
        try:
            run.check_budget()
            # 作用：包含历史回填和工具定义。服务端限制生成长度，客户端再核对实际消息。
            payload.setdefault("max_tokens", 1024)
            if len(json.dumps(payload, ensure_ascii=False).encode()) > 32768:
                raise LlmUnavailableError("模型输入超限")
            run.rounds += 1
            key = await asyncio.to_thread(self._reserve, channel, run)
            start = monotonic()
            # 业务：占额等待也消耗调查时间。异步总超时可打断持续分块的响应。
            timeout = min(run.remaining(), 7 if channel == "assistant" else 7.5)
            async with asyncio.timeout(timeout):
                tls = await asyncio.to_thread(_assistant_tls)
                async with httpx.AsyncClient(verify=tls, trust_env=False, timeout=timeout,
                                             transport=self._transport) as client:
                    run.remaining()
                    stats.update(model=self._model, calls=1)
                    response = await client.post(f"{self._base_url}/v1/chat/completions",
                                                 headers={"Authorization": f"Bearer {self._api_key}"}, json=payload)
            run.remaining()
            if response.status_code == 429:
                outcome = "rate_limited"
                raise LlmUnavailableError("模型限流")
            if response.status_code != 200:
                raise LlmUnavailableError("模型接口异常")
            choice = self._choice(response, stats)
            message = choice["message"]
            if choice.get("finish_reason") == "length" or len(json.dumps(message, ensure_ascii=False).encode()) > 8192:
                outcome = "output_limit"
                raise LlmUnavailableError("模型输出超限")
            if channel == "assistant":
                if choice.get("finish_reason") != "stop" or message.get("tool_calls") or message.get("function_call"):
                    raise ValueError
                message = strict_json(message["content"])
            elif channel == "completion" and not isinstance(message.get("content"), str):
                raise ValueError
            outcome = "success"
            return message
        except asyncio.CancelledError:
            outcome = "cancelled"
            raise
        except (TimeoutError, httpx.TimeoutException):
            outcome = "timeout"
            raise LlmUnavailableError("模型超时") from None
        except (httpx.HTTPError, OSError):
            outcome = "network_error"
            raise LlmUnavailableError("网络不可用") from None
        except (AttributeError, IndexError, KeyError, TypeError, ValueError, RecursionError):
            outcome = "invalid"
            raise LlmUnavailableError("模型输出无效") from None
        except LlmUnavailableError:
            raise
        except Exception:
            # 作用：传输实现也可能抛出非 HTTP 异常。禁止把第三方错误正文带入日志或 API。
            raise LlmUnavailableError("模型接口异常") from None
        finally:
            # 业务：已占额即使失败也不退款，写回异常保留 pending，不自动重发。
            if key:
                await asyncio.to_thread(self._finish, key, start, outcome, stats)

    def complete(
        self,
        system: str,
        user: str,
        *,
        json_mode: bool = True,
        temperature: float = 0,
    ) -> dict:
        """调用一次 Chat Completions；json_mode 强制 JSON 输出（抽取/分类用，便于工具校验）

        返回：json_mode=True → 解析后的 dict；json_mode=False → {"text": "<模型输出>"}
        失败：一律抛 LlmUnavailableError（不抛原始异常，调用方只需处理这一种）
        """
        payload = self._payload(system, user, temperature)
        if json_mode:
            payload["response_format"] = {"type": "json_object"}

        content = asyncio.run(self._request(payload, "completion", ModelRun(), {}))["content"]
        if not json_mode:
            return {"text": content}
        return _extract_json(content)

    async def complete_message(
        self,
        system: str,
        messages: list[dict],
        tools: list[dict] | None = None,
        *,
        run: ModelRun,
    ) -> dict:
        """单次 Chat Completions 返回原生 assistant 消息（#32 函数调用循环用）

        业务：消息仅供本地校验，下一轮由工具层重建允许的调用和回填。
        返回：assistant 消息 dict（`content` 可 None——模型要求调用工具时通常无正文；
              `tool_calls` 存在则含 OpenAI 规范 {id, type, function{name, arguments}}）。
        失败：一律抛 LlmUnavailableError（不抛原始异常，调用方只需处理这一种）
        """
        payload: dict = {
            "model": self._model,
            "messages": [{"role": "system", "content": system}, *messages],
            "temperature": 0,
        }
        if tools:
            payload["tools"] = tools  # OpenAI 函数定义；缺省 tool_choice=auto

        return await self._request(payload, "tools", run, {})
