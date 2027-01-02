"""本地 SQLite 批次定时快照与独立恢复。显式指定两端，不读取 .env 或服务器密钥。"""
import argparse
import hashlib
import json
import shutil
import sqlite3
import sys
from contextlib import closing, ExitStack
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from time import monotonic, sleep
from uuid import uuid4

from app.core.state import original_keys

BEIJING = timezone(timedelta(hours=8))
DATABASES = ("flowinvoice.db", "checkpoints.sqlite")


def files(root: Path):
    """只允许业务库、检查点、清单和本地权威原件，排除临时上传、日志和测试下载。"""
    paths = [root / name for name in (*DATABASES, "manifest.json")]
    objects = root / "objects"
    if not objects.is_dir() or objects.resolve() != objects:
        raise ValueError("原件目录不可用")
    for item in objects.rglob("*"):
        if item.is_symlink() or item.resolve() != item:
            raise ValueError("禁止链接")
        if item.is_file():
            paths.append(item)
    if any(not p.is_file() or p.resolve() != p for p in paths):
        raise ValueError("文件不完整")
    return paths


def verify(root: Path) -> dict:
    """读回两库、原件与摘要，缺票或损坏即拒绝交付。"""
    paths = files(root)
    json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    for name in DATABASES:
        uri = (root / name).as_uri() + "?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("数据库校验失败")
            if name == "flowinvoice.db":
                originals = {p.relative_to(root / "objects").as_posix() for p in paths if p.is_relative_to(root / "objects")}
                for key, in db.execute("SELECT file_key FROM invoices WHERE file_key <> ''"):
                    if key not in originals:
                        raise ValueError("缺少票据原件")
                # 业务：拒收票不入发票池，但在原单中仍须可下载。
                for state, in db.execute("SELECT state_json FROM requests"):
                    if not original_keys(json.loads(state)) <= originals:
                        raise ValueError("缺少单据附件")
            else:
                db.execute("SELECT 1 FROM checkpoints LIMIT 1")
    hashes = {}
    for p in paths:
        with p.open("rb") as stream:
            hashes[p.relative_to(root).as_posix()] = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"sha256": hashes, "bytes": sum(p.stat().st_size for p in paths)}


def snapshot(source: Path, destination: Path, restore: bool = False) -> dict:
    """新目录首次写入，完成标记最后生成。失败保留现场，禁止覆盖旧批次。"""
    started = monotonic()
    source, destination = source.resolve(strict=True), destination.resolve()
    if destination.is_relative_to(source) or source.is_relative_to(destination):
        raise ValueError("源与目标必须独立")
    if restore:
        expected = json.loads((source / "snapshot.json").read_text(encoding="utf-8"))
        if verify(source) != expected:
            raise ValueError("备份校验失败")
        target = destination
    else:
        target = destination / (datetime.now(BEIJING).strftime("%Y%m%d-%H%M%S-") + uuid4().hex[:10])
    target.mkdir(mode=0o700, parents=True)
    (target / "objects").mkdir()
    with ExitStack() as locks:
        if not restore:
            # 作用：按固定顺序短暂阻止两库写入，独立只读连接通过 backup API 合并 WAL。
            for name in DATABASES:
                db_path = source / name
                if db_path.resolve() != db_path:
                    raise ValueError("禁止数据库链接")
                conn = locks.enter_context(closing(sqlite3.connect(db_path.as_uri() + "?mode=rw", uri=True)))
                conn.execute("BEGIN IMMEDIATE")
        for p in files(source):
            copy = target / p.relative_to(source)
            copy.parent.mkdir(parents=True, exist_ok=True)
            if restore or p.parent != source or p.name not in DATABASES:
                shutil.copyfile(p, copy)
                continue
            with closing(sqlite3.connect(p.as_uri() + "?mode=ro", uri=True)) as src, \
                    closing(sqlite3.connect(copy)) as dst:
                src.backup(dst)
                dst.execute("PRAGMA journal_mode=DELETE")
                if p.name == "flowinvoice.db":
                    # 业务：恢复后必须重新登录，历史快照不能复活已退出会话。
                    dst.execute("UPDATE auth_sessions SET revoked_at=0 WHERE revoked_at IS NULL")
                    dst.commit()
    info = verify(target)
    if restore:
        if info != expected:
            raise ValueError("恢复校验失败")
    else:
        with (target / "snapshot.json").open("x", encoding="utf-8") as marker:
            json.dump(info, marker)
    return dict(batch=target.name, files=len(info["sha256"]), bytes=info["bytes"],
                elapsed_ms=round((monotonic() - started) * 1000, 2))


def main():
    """按北京时间单次或每日触发。失败向标准错误告警，单次返回非零，常驻保留下次调度。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("backup", "restore"))
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--at", type=time.fromisoformat, help="北京时间 HH:MM[:SS]")
    parser.add_argument("--daily", action="store_true")
    args = parser.parse_args()
    if args.daily and not args.at or args.at and (args.at.tzinfo or args.action != "backup"):
        parser.error("定时仅用于备份，--daily 需指定不带时区的 --at")
    while True:
        if args.at:
            now = datetime.now(BEIJING)
            due = datetime.combine(now.date(), args.at, BEIJING)
            if due <= now:
                due += timedelta(days=1)
            print("SCHEDULED", due.isoformat(), flush=True)
            sleep((due - now).total_seconds())
        try:
            result = snapshot(args.source, args.destination, args.action == "restore")
            print(json.dumps(dict(action=args.action, time=datetime.now(BEIJING).isoformat(), **result)), flush=True)
        except Exception as exc:
            # 作用：不回显含票名、账号或宿主路径的异常内容，便于由进程监控收集。
            print("ALERT", datetime.now(BEIJING).isoformat(), args.action, type(exc).__name__, file=sys.stderr, flush=True)
            if not args.daily:
                return 1
        if not args.daily:
            return 0


if __name__ == "__main__":
    sys.exit(main())
