"""S17-02。独立 SQLite 和模拟传输，不读私有配置、不连接模型。"""
import asyncio
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from app.adapters.llm import LLMClient, LlmUnavailableError, ModelRun
from app.adapters.storage import SqliteStorage
from app.graphs.businesses.travel.module import TravelModule
from app.graphs.businesses.travel.summary import build_travel_summary
from app.tools.llm_tool import LlmTool
from scripts.server import configure_models


def review_state():
    """每次执行用不同的本单票据，确保触发的是计量上限而非重复调用拒绝。"""
    tickets = [{"upload_index": i, "ticket_ref": f"local#{i}"} for i in range(1, 9)]
    items = [{"rule_id": "T01", "ticket_ref": t["ticket_ref"], "limit": "300.00"} for t in tickets]
    return {"request_id": "local", "tickets": tickets, "risk_report": {"items": items}}


def reply(count=0, offset=0):
    """模型可在同一轮要求多次工具执行，末轮可提前结束。"""
    calls = [{"id": str(i), "type": "function", "function": {"name": "search_policy",
              "arguments": json.dumps({"rule_id": "T01", "ticket": f"T{i + 1}"})}}
             for i in range(offset, offset + count)]
    choice = {"message": {"content": '{"focus":[]}', "tool_calls": calls}, "finish_reason": "stop"}
    return httpx.Response(200, json={"choices": [choice], "usage": {"total_tokens": 9}})


@pytest.mark.parametrize("mode", ["rules", "shadow", "assist"])
@pytest.mark.parametrize("online", [False, True])
def test_independent_modes(tmp_path, monkeypatch, mode, online):
    """同一服务入口切换六种组合，实际出站次数和计量模式逐一对账。"""
    path = tmp_path / "meter.db"
    state = SimpleNamespace(container=SimpleNamespace(storage=SqliteStorage(path), llm_tool=None))
    monkeypatch.setenv("FLOWINVOICE_ASSISTANT_ONLINE", str(int(online)))
    monkeypatch.setenv("FLOWINVOICE_REVIEW_MODE", mode)
    monkeypatch.setenv("FLOWINVOICE_REVIEW_BATCH", "isolated")
    configure_models(state, "isolated", "test-only")
    assert state.review_mode == mode and state.container.llm_tool is None
    assert bool(state.assistant_tool) == online and bool(state.review_client) == (mode != "rules")
    expected = []
    with patch.object(httpx.AsyncClient, "post", return_value=reply()) as post:
        if state.review_client:
            asyncio.run(state.review_client.complete_message("", [], run=ModelRun()))
            expected.append((mode, "tools"))
        if state.assistant_tool:
            asyncio.run(state.assistant_tool._client.assistant_completion("", "", {}))
            expected.append(("assistant", "assistant"))
        assert post.await_count == len(expected)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT mode, channel FROM model_usage ORDER BY rowid").fetchall() == expected
    configure_models(state, "other", "test-only")
    assert state.review_client is None and bool(state.assistant_tool) == online
    configure_models(state, "isolated", " ")
    assert state.review_mode == "rules" and state.review_client is state.assistant_tool is None


def test_shadow_race_and_upgrade(tmp_path, monkeypatch):
    """S16 旧行与新行共同占额。重启后影子并发不能突破子限或抢走最后一席。"""
    path = tmp_path / "meter.db"
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""CREATE TABLE model_usage(call_id TEXT PRIMARY KEY, started_at BIGINT NOT NULL,
            channel TEXT NOT NULL, outcome TEXT NOT NULL, elapsed_ms BIGINT, prompt_tokens BIGINT,
            completion_tokens BIGINT, total_tokens BIGINT);
            INSERT INTO model_usage VALUES ('old', 57599, 'assistant', 'success', 1, 4, 3, 7);""")
    stores = [SqliteStorage(path) for _ in range(6)]
    monkeypatch.setattr("app.core.config.LLM_DAILY_CALLS", 4)
    monkeypatch.setattr("app.core.config.LLM_SHADOW_DAILY_CALLS", 1)

    def compete(storage):
        """每个服务实例使用独立客户端。"""
        client = LLMClient(storage=storage, api_key="test-only", mode="shadow")
        try:
            return asyncio.run(client.complete_message("", [], run=ModelRun()))
        except LlmUnavailableError as exc:
            assert "额度已用尽" in str(exc)

    with patch("app.adapters.auth_storage.time", return_value=57599), \
            patch.object(httpx.AsyncClient, "post", return_value=reply()) as post, ThreadPoolExecutor(6) as pool:
        assert sum(map(bool, pool.map(compete, stores))) == post.await_count == 1
        monkeypatch.setattr("app.core.config.LLM_SHADOW_DAILY_CALLS", 10)
        assert sum(map(bool, pool.map(compete, stores))) == 1 and post.await_count == 2
        restarted = SqliteStorage(path)
        assert restarted.reserve_model_call("assistant", 4)
        assert restarted.model_usage_today() == dict(calls=4, tokens=25, unknown_calls=1)
        assert not compete(restarted) and post.await_count == 2
    with patch("app.adapters.auth_storage.time", return_value=57600):
        assert SqliteStorage(path).model_usage_today()["calls"] == 0


@pytest.mark.parametrize("sequence,rounds,tools,success", [
    ([2, 1, 0], 3, 3, True), ([1, 1, 1, 1], 4, 3, False), ([4, 4], 2, 6, False),
])
def test_run_limits(tmp_path, sequence, rounds, tools, success):
    """四轮与六次执行先到先停，所有请求共享调查编号并逐轮占额。"""
    path = tmp_path / "meter.db"
    storage = SqliteStorage(path)
    run = ModelRun()
    sent = []

    def respond(request):
        payload = json.loads(request.content)
        sent.append(payload["max_tokens"])
        assert storage.model_usage_today()["calls"] == len(sent)
        return reply(sequence[len(sent) - 1], sum(sequence[:len(sent) - 1]))

    client = LLMClient(storage=storage, mode="shadow", api_key="test-only", transport=httpx.MockTransport(respond))
    with patch("app.tools.llm_tool.ModelRun", return_value=run):
        result = asyncio.run(LlmTool(client).agentic_summary(review_state()))
    assert result == ({"focus": []} if success else {"reason": "unavailable"})
    assert sent == [1024] * rounds and run.tools == tools
    with closing(sqlite3.connect(path)) as db:
        rows = db.execute("SELECT run_id, round_no, total_tokens FROM model_usage ORDER BY rowid").fetchall()
        assert rows[0][0] and rows == [(rows[0][0], n + 1, 9) for n in range(rounds)]


def test_deadline_and_sizes(tmp_path, monkeypatch):
    """单次输入、输出和回填超限时停止，工具消耗的时间也从第二轮扣除。"""
    db = SqliteStorage(tmp_path / "meter.db")
    client = LLMClient(storage=db, mode="assist", api_key="test-only")
    tool = LlmTool(client)
    with patch.object(httpx.AsyncClient, "post", return_value=reply(1)) as post:
        with pytest.raises(LlmUnavailableError, match="输入超限"):
            asyncio.run(client.complete_message("大" * 11000, [], run=ModelRun()))
        assert post.await_count == db.model_usage_today()["calls"] == 0
        with patch.object(ModelRun, "MAX_TOOL_CHARS", 5):
            assert asyncio.run(tool.agentic_summary(review_state())) == {"reason": "result_limit"}
        assert post.await_count == 1
        with patch("app.adapters.llm.monotonic", return_value=0) as clock:
            from app.tools.review import tool_messages

            def slow(*args):
                messages = tool_messages(*args)
                clock.return_value = 25
                return messages

            with patch("app.tools.llm_tool.tool_messages", side_effect=slow):
                assert asyncio.run(tool.agentic_summary(review_state())) == {"reason": "unavailable"}
            assert post.await_count == 2
        post.return_value = httpx.Response(200, json={"choices": [{"message": {"content": "x" * 8193}}]})
        with pytest.raises(LlmUnavailableError, match="输出超限"):
            asyncio.run(client.complete_message("", [], run=ModelRun()))
        assert post.await_count == 3
        monkeypatch.setattr(ModelRun, "MAX_SECONDS", 0)
        with pytest.raises(LlmUnavailableError, match="模型超时"):
            asyncio.run(client.complete_message("", [], run=ModelRun()))
        assert post.await_count == db.model_usage_today()["calls"] == 3


def test_cancel_rate_limit_and_meter_failure(tmp_path, monkeypatch):
    """请求已发后取消、限流、写回失败都不退额，重启仍按规则降级。"""
    path = tmp_path / "meter.db"
    storage = SqliteStorage(path)
    monkeypatch.setattr("app.core.config.LLM_DAILY_CALLS", 3)
    client = LLMClient(storage=storage, mode="assist", api_key="test-only")

    async def cancel():
        started = asyncio.Event()

        async def block(*args, **kwargs):
            started.set()
            await asyncio.sleep(10)

        with patch.object(httpx.AsyncClient, "post", side_effect=block):
            task = asyncio.create_task(client.complete_message("", [], run=ModelRun()))
            await asyncio.wait_for(started.wait(), 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    asyncio.run(cancel())
    with patch.object(httpx.AsyncClient, "post", side_effect=[httpx.Response(429), reply()]) as post:
        with pytest.raises(LlmUnavailableError, match="模型限流"):
            asyncio.run(client.complete_message("", [], run=ModelRun()))
        with patch.object(storage, "finish_model_call", side_effect=sqlite3.OperationalError("private")):
            with pytest.raises(LlmUnavailableError, match="模型计量不可用"):
                asyncio.run(client.complete_message("", [], run=ModelRun()))
        # 业务：重启后调查仍受当日额度限制，原图只用规则总结。
        restarted = LLMClient(storage=SqliteStorage(path), mode="assist", api_key="test-only")
        assert asyncio.run(LlmTool(restarted).agentic_summary(review_state())) == {"reason": "unavailable"}
        module = TravelModule(SimpleNamespace(llm_tool=LlmTool(restarted)))
        state = {"invoice_data": {"amount": "500"}, "verification": {"note": "模拟"}}
        with patch.object(restarted, "complete") as old:
            assert module.build_summary(state) == build_travel_summary(state)
            old.assert_not_called()
        assert post.await_count == 2
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT outcome FROM model_usage ORDER BY rowid").fetchall() == [
            ("cancelled",), ("rate_limited",), ("pending",)]
    assert storage.model_usage_today() == dict(calls=3, tokens=None, unknown_calls=3)


def test_zero_and_midnight(tmp_path, monkeypatch):
    """总额或影子子限为零不外发。同一调查跨午夜重新占额，不重置调查轮次。"""
    db = SqliteStorage(tmp_path / "meter.db")
    client = LLMClient(storage=db, mode="shadow", api_key="test-only")
    with patch.object(httpx.AsyncClient, "post", return_value=reply()) as post:
        for limit, shadow in [(0, 1), (100, 0)]:
            monkeypatch.setattr("app.core.config.LLM_DAILY_CALLS", limit)
            monkeypatch.setattr("app.core.config.LLM_SHADOW_DAILY_CALLS", shadow)
            with pytest.raises(LlmUnavailableError, match="额度已用尽"):
                asyncio.run(client.complete_message("", [], run=ModelRun()))
        assert post.await_count == db.model_usage_today()["calls"] == 0
        monkeypatch.setattr("app.core.config.LLM_SHADOW_DAILY_CALLS", 1)
        run = ModelRun()
        for now in (57599, 57600):
            with patch("app.adapters.auth_storage.time", return_value=now):
                asyncio.run(client.complete_message("", [], run=run))
                assert db.model_usage_today()["calls"] == 1
        assert run.rounds == post.await_count == 2
