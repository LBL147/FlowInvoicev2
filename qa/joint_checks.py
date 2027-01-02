"""S16-10 单进程 Linux 验收。只输出耗时、计数和校验结论。"""
import json
import select
import sqlite3
import subprocess
import sys
from pathlib import Path
from contextlib import closing
from time import monotonic
from unittest.mock import patch
from urllib.request import urlopen


def monitor(port):
    """在独立解释器内按 Compose 的 3 秒超时探测，避免被 OCR 线程同时阻塞。"""
    # 作用：父进程关闭管道即结束；每次只输出单调时钟和结果，不传递业务数据。
    while not select.select([sys.stdin], [], [], 0.25)[0]:
        start = monotonic()
        error = None
        try:
            with urlopen(f"http://127.0.0.1:{port}/healthz", timeout=3) as response:
                assert response.status == 200 and json.load(response) == {"status": "ok"}
        except Exception as exc:
            error = type(exc).__name__
        end = monotonic()
        # 作用：只在本批 PID 命名空间采样，RSS 含子进程及共享页。
        rss = 0
        for status in Path("/proc").glob("[0-9]*/status"):
            try:
                rss += sum(int(s.split()[1]) for s in status.read_text().splitlines() if s.startswith("VmRSS:"))
            except (ProcessLookupError, FileNotFoundError):
                continue
        print(json.dumps([start, end, error, rss]), flush=True)


def run_monitored(server, folder, port):
    """只计入整次 HTTP 往返都在真实识别调用内的探测，使用 Compose 超时。"""
    from app.tools.ocr_tool import PaddleOcrProvider
    from app.api import dashboard

    recognize = PaddleOcrProvider.recognize
    spans = []
    renders = []
    render = dashboard.render_report

    def measured(data, file_format):
        """记录实际文件生成区间，排除只在浏览器排队的请求。"""
        start = monotonic()
        content = render(data, file_format)
        renders.append((start, monotonic(), file_format))
        return content

    def timed(provider, image_path):
        """仅在测试进程记录调用边界，保留模型、锁、识别结果和异常。"""
        start = monotonic()
        try:
            return recognize(provider, image_path)
        finally:
            spans.append((start, monotonic()))

    # 作用：探测与应用使用同一 Linux 单调时钟。探测记录保存在本批本地目录，避免管道写满。
    with (folder / "health.jsonl").open("x+", encoding="utf-8") as log:
        with subprocess.Popen([sys.executable, "-m", "qa.joint_checks", port],
                              stdin=subprocess.PIPE, stdout=log) as probe, patch.object(PaddleOcrProvider, "recognize", timed):
            with patch.object(dashboard, "render_report", measured):
                server.run()
        assert probe.returncode == 0
        log.seek(0)
        observations = [json.loads(line) for line in log]
    # 业务：识别中发出、识别后才返回的慢请求和超时也计入失败判定。
    probes = [(x, y) for x, y, _, _ in observations if any(a <= x <= b for a, b in spans)]
    failures = [error for x, _, error, _ in observations if error and any(a <= x <= b for a, b in spans)]
    # 作用：重叠的识别调用共享探测，汇总时每个请求只计一次。
    hits = [sum(a <= x <= y <= b for x, y in probes) for a, b in spans]
    elapsed = sorted((y - x) * 1000 for x, y in probes if any(a <= x <= y <= b for a, b in spans))
    durations = [(y - x) * 1000 for x, y in probes]
    if len(hits) < 7 or not min(hits) or failures or max(durations) >= 3000:
        print("PROBES", hits, failures, max(durations, default=0), file=sys.stderr)
        raise AssertionError("识别期间健康检查未通过")
    report = dict(ocr_calls=len(hits), per_call=hits, probes=len(elapsed), failures=len(failures),
                  sent=len(durations), max_ms=round(max(durations), 2),
                  p95_ms=round(elapsed[(len(elapsed) * 95 - 1) // 100], 2))

    extra = {}
    if "--load" in sys.argv:
        concurrent = {fmt: round((y - x) * 1000, 2) for x, y, fmt in renders
                      if any(a <= x <= y <= b for a, b in spans)}
        assert set(concurrent) == {"xlsx", "pdf"}
        peak = max(rss for x, _, _, rss in observations if any(a <= x <= b for a, b in spans))
        extra["load"] = dict(render_ms=concurrent, peak_rss_kib=peak,
                             ocr_ms=[round((b - a) * 1000, 2) for a, b in spans])
    # 业务：除种入的一笔历史直报，本批只能有一笔占用、两次批准和一次付款。
    for filename in ("flowinvoice.db", "checkpoints.sqlite"):
        with closing(sqlite3.connect((folder / filename).as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            if filename == "flowinvoice.db":
                (rid, amount), = db.execute("SELECT request_id, amount FROM advance_reservations")
                assert amount == 2978.50
                records = db.execute("SELECT actor, decision FROM approval_records WHERE request_id=? ORDER BY id",
                                     (rid,)).fetchall()
                assert records == [("2001", "approve"), ("4001", "approve"), ("3001", "pay")]
                assert db.execute("SELECT COUNT(*) FROM approval_records WHERE decision='pay'").fetchone() == (2,)
                assert db.execute("SELECT COUNT(*) FROM requests WHERE status='paid'").fetchone() == (2,)
                exports = db.execute("SELECT actor, count(*) FROM auth_audit WHERE action='dashboard.export' "
                                     "AND result='success' GROUP BY actor ORDER BY actor").fetchall()
                assert exports == [("3001", 10 if extra else 8), ("4001", 2)]
    print("JOINT_OK " + json.dumps(dict(health=report, records=records, reserved=amount, exports=exports,
                                       integrity="ok", foreign_keys="ok", **extra)), file=sys.stderr)


if __name__ == "__main__":
    monitor(int(sys.argv[1]))
