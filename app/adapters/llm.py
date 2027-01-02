# app/adapters/llm.py —— LLM 适配器（DeepSeek，OpenAI 兼容 Chat Completions）
# 业务：LLM 只做"理解与表达"（识别/总结/分类/解释），不碰钱与真伪的判定（docs/03 §3 混合决策 + docs/04 识别≠验真）。
#       无 key / 网络失败 / 返回异常 → 抛 LlmUnavailableError，调用方降级确定性路径，主流程不被打断。
#       可替换适配器：换 OpenAI/通义/Kimi 只改 base_url 与模型名（对应 docs/01 §6 依赖倒置）。
import asyncio
import json
import re
from time import monotonic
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


class LLMClient:
    """OpenAI 兼容 Chat Completions 客户端（默认 DeepSeek；client 可注入便于测试 MockTransport）"""

    def __init__(
        self,
        *,
        storage,
        api_key: str = LLM_API_KEY,
        model: str = LLM_MODEL,
        base_url: str = LLM_BASE_URL,
        client: httpx.Client | None = None,
    ):
        self._storage = storage
        self._api_key = api_key
        self._model = model
        self._base_url = base_url.rstrip("/")
        self._client = client or httpx.Client(timeout=7.5, trust_env=False)

    def _payload(self, system: str, user: str, temperature: float) -> dict:
        """同步图节点与异步助手共用兼容接口的消息结构。"""
        return {"model": self._model, "temperature": temperature, "messages": [
            {"role": "system", "content": system}, {"role": "user", "content": user},
        ]}

    def _reserve(self, channel):
        """占额失败时禁止外发，调用方仍可返回确定性结果。"""
        if not self._api_key:
            raise LlmUnavailableError("未配置助手密钥")
        try:
            key = self._storage.reserve_model_call(channel, config.LLM_DAILY_CALLS)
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

    @staticmethod
    def _choice(response, stats):
        """共享兼容接口的计量白名单。缺失 token 记为未知，不估算费用。"""
        if response.status_code != 200:
            raise LlmUnavailableError("模型限流" if response.status_code == 429 else "模型接口异常")
        body = response.json()
        if isinstance(body.get("model"), str) and re.fullmatch(r"deepseek-[\w.-]{1,64}", body["model"], re.I):
            stats["returned_model"] = body["model"]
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
        """单据及财务助手共用短请求，外层总超时取消时仍登记用量。"""
        key = await asyncio.to_thread(self._reserve, "assistant")
        start, outcome = monotonic(), "failed"
        try:
            payload = self._payload(system, user, 0)
            payload.update(response_format={"type": "json_object"}, thinking={"type": "disabled"}, max_tokens=384)
            tls = await asyncio.to_thread(_assistant_tls)
            # 作用：总时限早于工具层 7.6 秒的取消上限，慢分块也按超时登记。
            async with asyncio.timeout(7), httpx.AsyncClient(verify=tls, trust_env=False, timeout=7) as client:
                stats.update(model=self._model, calls=1)
                response = await client.post(f"{self._base_url}/v1/chat/completions",
                                             headers={"Authorization": f"Bearer {self._api_key}"}, json=payload)
            choice = self._choice(response, stats)
            if choice.get("finish_reason") != "stop":
                raise ValueError
            result = json.loads(choice["message"]["content"])
            outcome = "success"
            return result
        except asyncio.CancelledError:
            outcome = "cancelled"
            raise
        except (TimeoutError, httpx.TimeoutException):
            outcome = "timeout"
            raise LlmUnavailableError("模型超时") from None
        except httpx.HTTPError:
            raise LlmUnavailableError("网络不可用") from None
        except (AttributeError, IndexError, KeyError, TypeError, ValueError, RecursionError):
            raise LlmUnavailableError("模型输出无效") from None
        finally:
            await asyncio.to_thread(self._finish, key, start, outcome, stats)

    def _request(self, payload, channel):
        """同步图每一轮独立占额，超时、异常与无额度均走原有规则路径。"""
        key = self._reserve(channel)
        start, outcome, stats = monotonic(), "failed", {}
        try:
            response = self._client.post(
                f"{self._base_url}/v1/chat/completions",
                headers={"Authorization": f"Bearer {self._api_key}"},
                json=payload, timeout=7.5,
            )
            message = self._choice(response, stats)["message"]
            if channel == "completion" and not isinstance(message.get("content"), str):
                raise ValueError
            outcome = "success"
            return message
        except httpx.TimeoutException:
            outcome = "timeout"
            raise LlmUnavailableError("模型超时") from None
        except httpx.HTTPError:
            raise LlmUnavailableError("网络不可用") from None
        except (AttributeError, IndexError, KeyError, TypeError, ValueError, RecursionError):
            raise LlmUnavailableError("模型输出无效") from None
        finally:
            self._finish(key, start, outcome, stats)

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

        content = self._request(payload, "completion")["content"]
        if not json_mode:
            return {"text": content}
        return _extract_json(content)

    def complete_message(
        self,
        system: str,
        messages: list[dict],
        tools: list[dict] | None = None,
    ) -> dict:
        """单次 Chat Completions 返回原生 assistant 消息（#32 函数调用循环用）

        业务：工具调用的对话需要保留 assistant 的 tool_calls 原文与后续 tool 角色回填，
              json_mode 与 response_format 不能和 tools 同时用（接口冲突）→ 不强制 JSON。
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

        return self._request(payload, "tools")
