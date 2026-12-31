"""S16-07 仅接受已知离线批次。停写后备份、异目录恢复，在另一份副本上两次升级。"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
from contextlib import closing
from datetime import date
from pathlib import Path

from scripts.seed_demo import BATCHES, configure_demo, write_tickets

DATABASES = ("flowinvoice.db", "checkpoints.sqlite")
FILES = ("uploads", "objects", "tickets")
SOURCES = {
    "paid": "20261230-s13-browser-ca5fa1a25d",
    "pending": "20261230-qa-api-2cb0ea1b3f",
    "audit": "20261231-s16-users-38f310a8f4",
}


def fingerprint(root: Path) -> dict:
    """只比较内存指纹，不在报告中写入业务数据、凭据或其摘要。"""
    result = {}
    for filename in DATABASES:
        with closing(sqlite3.connect((root / filename).as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            for table, in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                assert re.fullmatch(r"\w+", table)
                digest = hashlib.sha256()
                for row in db.execute(f'SELECT * FROM "{table}" ORDER BY rowid'):
                    digest.update(repr(row).encode())
                result[filename, table] = digest.digest()
    for folder in FILES:
        for file in (root / folder).rglob("*"):
            if file.is_file():
                result[file.relative_to(root)] = hashlib.sha256(file.read_bytes()).digest()
    return result


def exercise(kind: str, name: str) -> None:
    """升级前保留原样备份。只在独立子目录读库，包含可能尚未合入的 WAL。"""
    assert os.environ["PYTHON_DOTENV_DISABLED"] == "1"
    assert re.fullmatch("s16-07-[a-f0-9]{10}", name)
    source = BATCHES / SOURCES[kind]
    directory = BATCHES / f"{date.today():%Y%m%d}-{name}"
    backup, restored = [directory.with_name(directory.name + suffix) for suffix in ("-backup", "-restore")]
    assert source.resolve() == source and not directory.exists()
    backup.mkdir()
    # 作用：原库仅做文件读取，排除日志、配置和旧证据。跨库一致性以已停止写入为前提。
    for filename in DATABASES:
        for suffix in ("", "-wal"):
            file = source / (filename + suffix)
            if not suffix or file.exists():
                shutil.copyfile(file, backup / file.name)
    for folder in FILES:
        if (source / folder).exists():
            shutil.copytree(source / folder, backup / folder)
    shutil.copyfile(source / "manifest.json", backup / "manifest.json")
    shutil.copytree(backup, restored)
    shutil.copytree(backup, directory)
    before = fingerprint(directory)
    assert fingerprint(restored) == before
    configure_demo(directory)
    from app.adapters.storage import SqliteStorage
    from app.adapters.mock_oa import MockUserProvider

    url = (directory / DATABASES[0]).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(url, uri=True)) as db:
        stats = {table: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in (
            "employees", "auth_accounts", "account_roles", "requests", "approval_records",
            "advance_reservations", "invoices", "approver_roles")}
        stats["states"] = dict(db.execute("SELECT status,count(*) FROM requests GROUP BY status"))
        stats["audit"] = db.execute("SELECT count(*) FROM auth_audit").fetchone()[0] if kind == "audit" else 0
        if kind != "audit":
            assert stats["auth_accounts"] == 6 and (DATABASES[0], "departments") not in before
    for run in range(2):
        MockUserProvider(SqliteStorage(directory / DATABASES[0]))
        after = fingerprint(directory)
        assert all(after[key] == value for key, value in before.items())
        with closing(sqlite3.connect(url, uri=True)) as db:
            assert not db.execute("SELECT dept FROM employees EXCEPT SELECT name FROM departments").fetchall()
            assert db.execute("SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN "
                              "('idx_auth_audit_time','idx_approval_audit')").fetchone()[0] == 2
            assert db.execute("SELECT count(*) FROM auth_audit").fetchone()[0] == stats["audit"]
        if run:
            assert previous == after
        previous = after
    if kind == "paid":
        # 业务：历史票只用于比对。新组使用本次生成的当日样票和新申请。
        day = date.today().isoformat()
        tickets = write_tickets(directory / "delivery", name, day, "模拟单位", "专组员工")
        with (directory / "delivery.json").open("x", encoding="utf-8") as out:
            json.dump(dict(batch=directory.name, date=day, tickets=tickets), out)
    with (directory / "upgrade.json").open("x", encoding="utf-8") as out:
        json.dump(dict(source=source.name, baseline=stats, recovery="matched", upgrades=2,
                       integrity="ok", foreign_keys="ok", preserved=True), out, indent=2)
    print(directory.name)


if __name__ == "__main__":
    exercise(*sys.argv[1:])
