"""S01 回归，在全新批次中验证原字段、重启和原件隔离。PYTEST_DONT_REWRITE"""
import json
import multiprocessing
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import date
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

from app.core.money import to_money
from scripts.seed_demo import BATCHES, ROOT, configure_demo


def test_default_directory(api_batch):
    """在新批次内复制配置源码验证默认路径，子进程的项目根也与现场隔离。"""
    sandbox = api_batch / "config_probe"
    module = sandbox / "app/core/config.py"
    module.parent.mkdir(parents=True, exist_ok=False)
    module.write_bytes((ROOT / "app/core/config.py").read_bytes())
    subprocess.run(
        [sys.executable, "-c", "from app.core.config import DATA_DIR, PROJECT_ROOT; "
         "assert DATA_DIR == PROJECT_ROOT / 'data'"],
        cwd=sandbox, env={**os.environ, "PYTHONPATH": "", "FLOWINVOICE_DATA_DIR": ""}, check=True,
    )


def test_legacy_sample():
    """原版付款详情应保留真实的单级审批和摘要，供后续 D04 兼容验证。"""
    from app.api.schemas import RequestDetail

    sample = Path(__file__).parent / "fixtures" / "legacy_paid.json"
    raw = json.loads(sample.read_text(encoding="utf-8"))
    assert "risk_report" not in raw and "policy_version" not in raw
    detail = RequestDetail.model_validate(raw)
    assert detail.status == "paid" and detail.summary
    assert to_money(detail.total_amount) == to_money("528.50")
    assert [r["decision"] for r in detail.approval_records] == ["approve", "pay"]


def check_batch(directory: Path, stage: str, password: str):
    """在独立进程中启动真实 lifespan，核对本批历史单与目标单。"""
    configure_demo(directory)
    from fastapi.testclient import TestClient

    from app.main import app

    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    tickets = manifest["tickets"]
    files = [(t["file"], (directory / "tickets" / t["file"]).read_bytes()) for t in tickets]
    history_id = manifest["history_request_id"]
    with TestClient(app) as client:
        # 作用：每个独立进程真实登录，客户端自动携带 Cookie，写入另附本会话令牌。
        info = client.post("/api/auth/login", json={"username": "1001", "password": password}).raise_for_status().json()
        # 业务：启动时只能有本批申请，历史直报和未批准的目标单都不能占用预算。
        advance, = client.get("/api/advances").raise_for_status().json()
        assert manifest["batch"] == directory.name.removesuffix("-copy")
        assert advance["app_id"] == manifest["app_id"] and manifest["batch"] in advance["purpose"]
        assert to_money(advance["estimated_amount"]) == to_money(advance["remaining_amount"]) == 1800
        assert to_money(advance["reserved_amount"]) == 0
        history = client.get(f"/api/requests/{history_id}").raise_for_status().json()
        assert history["status"] == "paid" and history["advance_application"] is None
        assert history["tickets"][0]["invoice_input"]["mode"] == "direct"
        assert history["invoice_data"]["invoice_type"] == "打车行程单"
        assert history["invoice_data"]["invoice_no"] == tickets[3]["invoice_no"]
        assert to_money(history["total_amount"]) == 260

        # 作用：各批复用日期流水号，核对图中的票号，防止只读业务库掩盖检查点串批。
        graph = app.state.container.graph
        snapshot = graph.get_state({"configurable": {"thread_id": history_id}})
        assert snapshot.values["invoice_data"]["invoice_no"] == tickets[3]["invoice_no"]
        rows = client.get("/api/requests").raise_for_status().json()
        if stage in ("inspect", "resume"):
            target, = [r for r in rows if r["request_id"] != history_id]
            request_id = target["request_id"]
            snapshot = graph.get_state({"configurable": {"thread_id": request_id}})
            assert snapshot.next == ("wait_reviewer",)
            result = client.get(f"/api/requests/{request_id}").raise_for_status().json()
        else:
            assert [r["request_id"] for r in rows] == [history_id]
            if stage == "ready":
                return
            # 业务：仅验证批显式关联申请，四票一次提交，保留另一批未提交。
            result = client.post(
                "/api/reimburse", files=[("files", file) for file in files],
                headers={"X-CSRF-Token": info["csrf_token"]},
                data={"employee_id": "1001", "mode": "advance", "app_id": advance["app_id"]},
            ).raise_for_status().json()
            request_id = result["request_id"]

        report = result["risk_report"]
        assert result["policy_version"] == "travel-demo-v1"
        assert report["review_count"] == 2 and report["notice_count"] == 0
        assert report["evidence_refs"] == [f"{request_id}#{i}" for i in range(1, 5)]
        hotel, budget, rail = report["items"]
        assert (hotel["rule_id"], hotel["upload_index"], hotel["observed"], hotel["limit"], hotel["difference"]) == (
            "T01", 3, "450.00", "300.00", "150.00")
        assert budget["rule_id"] == "BUD01" and budget["app_id"] == advance["app_id"]
        assert (budget["reserved_amount"], budget["observed"], budget["difference"]) == ("0.00", "2000.00", "200.00")
        assert rail["rule_id"] == "T02" and rail["observed"] == rail["limit"] == "二等座"
        assert rail["grade"] == "普通员工" and rail["action"] == "passed"
        assert result["tickets"][2]["field_sources"]["line_items"] == "xml"
        assert result["tickets"][0]["method"] == "regex"
        assert history_id not in json.dumps(result)
        assert result["status"] == "in_review" and result["current_step"] == "review"
        assert result["advance_application"]["app_id"] == advance["app_id"]
        accepted = [t["invoice_data"] for t in result["tickets"]]
        assert [t["invoice_type"] for t in accepted] == ["火车票", "机票", "酒店发票"]
        assert [t["invoice_no"] for t in accepted] == [t["invoice_no"] for t in tickets[:3]]
        assert all(t["date"] == manifest["date"] for t in accepted)
        assert accepted[0]["seat_class"] == "二等座"
        line, = accepted[2]["line_items"]
        assert line["quantity"] == 1 and to_money(line["unit_price"]) == to_money(line["amount"]) == 450
        rejected, = result["rejected"]
        assert rejected["category"] == "duplicate_invoice" and rejected["invoice_no"] == tickets[3]["invoice_no"]
        amounts = [to_money(t["amount"]) for t in accepted]
        assert amounts == [to_money("528.50"), to_money("1021.50"), to_money("450.00")]
        assert sum(amounts) == to_money(result["total_amount"]) == 2000
        assert sum(amounts) + to_money(rejected["amount"]) == 2260
        assert [c["item"] for c in result["compliance_checks"] if not c["passed"]] == [
            "住宿单价不超标准", "报销金额未超事前申请预估金额",
        ]
        assert [a["id"] for a in result["approval_chain"]] == ["2001", "4001"]

        # 作用：同时检查临时文件、对象副本和下载响应，覆盖被拒的中文原件。
        for item, (name, content) in zip(result["tickets"] + [rejected], files, strict=True):
            key = item["invoice_input"]["object_key"]
            assert (directory / "uploads" / key).read_bytes() == content
            assert (directory / "objects" / key).read_bytes() == content
            response = client.get(f"/api/requests/{request_id}/originals/{key}").raise_for_status()
            assert response.content == content and quote(name) in response.headers["content-disposition"]

        if stage in ("inspect", "resume"):
            # 业务：升级后核对原指派人的待办，只有续办阶段才推进检查点。
            auth = client.post("/api/auth/login", json={"username": "2001", "password": password}).raise_for_status()
            path = f"/api/requests/{request_id}"
            assert client.get(path).json()["allowed_actions"] == ["approve", "return"]
            if stage == "inspect":
                todos = client.get("/api/requests?approver_id=2001").raise_for_status().json()
                assert [row["request_id"] for row in todos] == [request_id]
                return
            decision = client.post(path + "/decide", headers={"X-CSRF-Token": auth.json()["csrf_token"]},
                                   json={"action": "approve", "comment": "重启后核对原件，同意特批"})
            assert decision.raise_for_status().json()["current_step"] == "leader_decision"
            assert graph.get_state({"configurable": {"thread_id": request_id}}).next == ("wait_leader",)


def run_batch(directory, stage, password):
    """每次使用全新的解释器，防止导入缓存或内存状态代替真正的重启。"""
    process = multiprocessing.get_context("spawn").Process(target=check_batch, args=(directory, stage, password))
    process.start()
    process.join()
    assert process.exitcode == 0, (directory, stage)


def test_s15_org_upgrade():
    """复制同一 S15 表结构的已付和在审批次，核对重复启动及调岗后的历史一致性。"""
    from app.adapters.storage import SqliteStorage
    from app.shared.access import PASSWORD_HASHER

    name = f"s16-02-{uuid4().hex[:10]}"
    password = secrets.token_urlsafe(24)
    subprocess.run([sys.executable, "-m", "scripts.seed_demo", "--batch", name, "--with-accounts"],
                   cwd=ROOT, check=True, input=password.encode())
    source = BATCHES / f"{date.today():%Y%m%d}-{name}"
    run_batch(source, "submit", password)
    # 作用：源进程退出后复制完整批次，原件、业务库和检查点保持配套。
    copy = shutil.copytree(source, source.with_name(source.name + "-copy"))

    def snapshot(directory):
        """逐表对比业务与检查点，组织、登录会话和追加的审计单独核对。"""
        with closing(sqlite3.connect(directory / "flowinvoice.db")) as db:
            accounts = db.execute("SELECT password_hash FROM auth_accounts").fetchall()
            assert len(accounts) == 6 and all(PASSWORD_HASHER.verify(h, password) for h, in accounts)
            sessions = set(db.execute("SELECT * FROM auth_sessions"))
            audit = set(db.execute("SELECT * FROM auth_audit"))
            exceptions = ('INSERT INTO "auth_sessions"', 'INSERT INTO "auth_audit"',
                          'INSERT INTO "employees"', 'INSERT INTO "approver_roles"')
            rows = [s for s in db.iterdump() if s.startswith("INSERT INTO") and not s.startswith(exceptions)]
        with closing(sqlite3.connect(directory / "checkpoints.sqlite")) as db:
            return rows, list(db.iterdump()), sessions, audit

    rows, checkpoints, sessions, audit = snapshot(source)
    storage = SqliteStorage(copy / "flowinvoice.db")
    for changed in (False, True):
        # 业务：先重复升级原始副本，再调岗并重复重启。两阶段都应由原复核人续办。
        if changed:
            storage.update_employee(dict(storage.get_employee("1001"), name="调岗测试", dept="研发部",
                                         manager="2003", email="test@example.invalid", grade="经理"))
            storage.set_approver("部门负责人", "2003")
        org = storage.load_org()
        for _ in range(2):
            run_batch(copy, "inspect", password)
            current, graph, active, events = snapshot(copy)
            assert current == rows and graph == checkpoints and sessions <= active
            # 业务：每次查验均由申请人、原复核人登录，旧记录只可保留，不得重写。
            assert audit < events and len(events - audit) == 2
            assert storage.load_org() == org
            sessions, audit = active, events
    run_batch(copy, "resume", password)


def test_batch_isolation_and_restart():
    """同名拒绝覆盖，切换后重启能恢复正确批次的图和四票详情。"""
    prefix = f"qa-{uuid4().hex[:10]}"
    password = secrets.token_urlsafe(24)
    directories = []
    # 业务：验证批次名中恰含模拟验真的失败标记时，四票仍按票池真实占用判重。
    for suffix in ("INVALID-verify", "ready"):
        name = f"{prefix}-{suffix}"
        command = [sys.executable, "-m", "scripts.seed_demo", "--batch", name, "--with-accounts"]
        subprocess.run(command, cwd=ROOT, check=True, input=password.encode())
        directory = BATCHES / f"{date.today():%Y%m%d}-{name}"
        directories.append(directory)
        assert (directory / "checkpoints.sqlite").is_file()
        assert (directory / "flowinvoice.db").is_file()

    # 作用：重放最后一次创建命令，需在任何写入前退出。
    verify, ready = directories
    before = {p: p.read_bytes() for p in ready.rglob("*") if p.is_file()}
    repeat = subprocess.run(command, cwd=ROOT, capture_output=True, env={**os.environ, "PYTHONUTF8": "1"})
    assert repeat.returncode != 0 and "拒绝覆盖" in repeat.stderr.decode()
    assert before == {p: p.read_bytes() for p in ready.rglob("*") if p.is_file()}

    for directory, stage in [(verify, "submit"), (ready, "ready"), (verify, "resume"), (ready, "ready")]:
        run_batch(directory, stage, password)
