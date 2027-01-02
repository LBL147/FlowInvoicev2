"""S16-14 离线运行保障。仅使用本次 pytest 的新建目录与模拟模型传输。"""
import asyncio
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import patch

import httpx
import pytest

from app.adapters.llm import LLMClient, LlmUnavailableError, ModelRun
from app.adapters.storage import SqliteStorage
from scripts.backup import main, snapshot


def test_shared_daily_limit(tmp_path):
    """模拟两个以上服务实例争用最后名额，跨北京时间零点重置。"""
    path = tmp_path / "meter.db"
    stores = [SqliteStorage(path) for _ in range(8)]
    with patch("app.adapters.auth_storage.time", return_value=57599), ThreadPoolExecutor(8) as pool:
        keys = list(pool.map(lambda db: db.reserve_model_call("assistant", 2), stores))
        assert len({key for key in keys if key}) == 2
        assert SqliteStorage(path).model_usage_today() == {"calls": 2, "tokens": None, "unknown_calls": 2}
    with patch("app.adapters.auth_storage.time", return_value=57600):
        assert stores[0].model_usage_today()["calls"] == 0
        assert stores[0].reserve_model_call("tools", 0) is None
        assert stores[0].reserve_model_call("tools", 1)


def test_model_channels(tmp_path, monkeypatch):
    """图节点与工具轮次同库占额，失败计次，计量故障时禁止外发。"""
    path = tmp_path / "meter.db"
    storage = SqliteStorage(path)
    sent = []

    def reply(request):
        sent.append(1)
        if len(sent) == 2:
            raise httpx.ReadTimeout("private")
        return httpx.Response(200, json={"choices": [{"message": {"content": "{}"}}],
                                         "usage": {"prompt_tokens": 6, "completion_tokens": 3, "total_tokens": 9}})

    monkeypatch.setattr("app.core.config.LLM_DAILY_CALLS", 2)
    client = LLMClient(storage=storage, api_key="test-only", transport=httpx.MockTransport(reply))
    assert client.complete("private", "private") == {}
    with pytest.raises(LlmUnavailableError, match="模型超时"):
        asyncio.run(client.complete_message("private", [], run=ModelRun()))
    with pytest.raises(LlmUnavailableError, match="额度已用尽"):
        client.complete("private", "private")
    with patch.object(storage, "reserve_model_call", side_effect=sqlite3.OperationalError("private")):
        with pytest.raises(LlmUnavailableError, match="模型计量不可用"):
            asyncio.run(client.complete_message("private", [], run=ModelRun()))
    assert len(sent) == 2 and storage.model_usage_today() == {"calls": 2, "tokens": 9, "unknown_calls": 1}
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT channel, outcome, total_tokens FROM model_usage ORDER BY channel").fetchall() == [
            ("completion", "success", 9), ("tools", "timeout", None)]
        assert "private" not in str(db.execute("SELECT * FROM model_usage").fetchall())


def test_snapshot_wal_and_restore(tmp_path):
    """持有未合并的 WAL，备份后修改源库和原件，恢复须与备份时一致。"""
    source = tmp_path / "live"
    (source / "objects").mkdir(parents=True)
    (source / "objects/a").write_bytes(b"original")
    (source / "manifest.json").write_text("{}")
    (source / "session.log").write_text("private")
    vault = tmp_path / "vault"
    with closing(sqlite3.connect(source / "flowinvoice.db")) as db, \
            closing(sqlite3.connect(source / "checkpoints.sqlite")) as graph:
        for conn in (db, graph):
            assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        db.executescript("""CREATE TABLE auth_sessions(revoked_at INTEGER);
            INSERT INTO auth_sessions VALUES(NULL);
            CREATE TABLE invoices(file_key TEXT); INSERT INTO invoices VALUES('a');
            CREATE TABLE requests(state_json TEXT);
            INSERT INTO requests VALUES('{"rejected":[{"invoice_input":{"object_key":"b"}}]}');""")
        graph.executescript("CREATE TABLE checkpoints(id INTEGER); INSERT INTO checkpoints VALUES(7);")
        # 业务：发票池完好也不能交付缺少拒收原件的快照。
        with pytest.raises(ValueError, match="缺少单据附件"):
            snapshot(source, vault)
        assert not list(vault.glob("*/snapshot.json"))
        (source / "objects/b").write_bytes(b"rejected")
        first = snapshot(source, vault)
        archived = vault / first["batch"]
        assert db.execute("SELECT revoked_at FROM auth_sessions").fetchone() == (None,)
        (source / "objects/a").write_bytes(b"changed")
        graph.executescript("INSERT INTO checkpoints VALUES(8);")
        second = snapshot(source, vault)
        assert second["batch"] != first["batch"]
    restored = tmp_path / "independent"
    assert snapshot(archived, restored, True)["bytes"] == first["bytes"]
    assert (restored / "objects/a").read_bytes() == b"original"
    assert (restored / "objects/b").read_bytes() == b"rejected"
    assert not (restored / "session.log").exists()
    with closing(sqlite3.connect(restored / "checkpoints.sqlite")) as graph:
        assert graph.execute("SELECT * FROM checkpoints").fetchall() == [(7,)]
    with closing(sqlite3.connect(restored / "flowinvoice.db")) as db:
        assert db.execute("SELECT revoked_at FROM auth_sessions").fetchone() == (0,)
    with pytest.raises(FileExistsError):
        snapshot(archived, restored, True)
    (archived / "objects/a").write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="备份校验失败"):
        snapshot(archived, tmp_path / "bad", True)
    assert not (tmp_path / "bad").exists()


def test_backup_alert(tmp_path, monkeypatch, capsys):
    """缺库向进程监控告警，返回非零，不输出本机路径。"""
    monkeypatch.setattr(sys, "argv", ["backup", "backup", str(tmp_path / "private"), str(tmp_path / "vault")])
    assert main() == 1
    error = capsys.readouterr().err
    assert "ALERT" in error and "backup" in error and "private" not in error
