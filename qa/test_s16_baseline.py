"""S17-01 在两份新库复现 S16 规则流程。只比较业务字段，排除单号、票号和绝对时间。"""
import json
import os
import secrets
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from scripts.seed_demo import BATCHES, ROOT, seed_batch


def test_s16_baseline():
    """新解释器隔离配置缓存，两批分别对照同一份固定预期。"""
    fixture = Path(__file__).parent / "fixtures/s16_baseline.json"
    expected = json.loads(fixture.read_text(encoding="utf-8"))
    for _ in range(2):
        directory = BATCHES / f"{date.today():%Y%m%d}-s17-01-{uuid4().hex[:10]}"
        # 作用：从解释器启动时加载离线拦截，覆盖建批、应用启动和关闭。
        subprocess.run([sys.executable, "-m", "qa.test_s16_baseline", directory.name], cwd=ROOT, check=True,
                       env={**os.environ, "PYTHONPATH": str(ROOT / "scripts/offline"), "PYTHONUTF8": "1"})
        actual = json.loads((directory / "baseline.json").read_text(encoding="utf-8"))
        assert actual.keys() == expected.keys()
        for case in expected:
            assert actual[case] == expected[case], (directory.name, case)


def replay(directory):
    """用真实登录和表单入口走完五例，模拟验真、邮件和付款沿用 S16 实现。"""
    import sitecustomize

    assert sitecustomize.blocked_requests == 0
    # 作用：连单独运行回放也拒绝已有批次，防止覆盖清单或复用历史票池。
    directory.mkdir(parents=True, exist_ok=False)
    password = secrets.token_urlsafe(24)
    with patch("scripts.seed_demo.read_demo_password", return_value=password):
        seed_batch(directory, date.today(), with_accounts=True, with_dashboard=True)

    from fastapi.testclient import TestClient

    from app.main import app
    from qa.test_business_session import advance, sign_in, ticket, travel_file

    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    with TestClient(app) as client, closing(sqlite3.connect(directory / "flowinvoice.db")) as db:
        server = client, password, manifest
        container = app.state.container
        storage = container.storage
        assert container.llm_tool is None and getattr(app.state, "assistant_tool", None) is None

        def overview():
            """业务：以同一出纳的公司范围核对当月待付和已付。"""
            sign_in(client, server, "3001")
            view = client.get("/api/dashboard/overview").raise_for_status().json()
            assert view["month"] == manifest["date"][:7]
            return view

        initial = overview()
        assert initial["metrics"]["approved"] == initial["metrics"]["in_review"] == "0.00"
        assert initial["metrics"]["paid"] == initial["trend"][-1]["amount"]
        result = {"paid_previous_current": [row["amount"] for row in initial["trend"][-2:]]}

        def submit(owner, files, data, actions):
            """逐步核对审批实绩、消息和台账，重提时保留原单关系但不输出单号。"""
            headers = sign_in(client, server, owner)
            detail = client.post("/api/reimburse", headers=headers, files=files, data=data).raise_for_status().json()
            rid = detail["request_id"]
            path = "/api/requests/" + rid
            assert detail["parent_request_id"] == data.get("parent_request_id") and rid != data.get("parent_request_id")
            assert detail["policy_version"] == "travel-demo-v1"
            # 业务：同时验证两路关闭时单据助手仍能在本地解释。
            reply = client.post("/api/assistant/ask", headers=headers,
                                json={"request_id": rid, "question": "金额怎么算？"}).raise_for_status().json()
            assert reply["mode"] == "rules"
            accepted, rejected = detail["tickets"] or [], detail["rejected"] or []
            assert all(t["mock_verification"] == "passed" for t in accepted + rejected)
            assert all(t["active_invoice_check"] == "unique" for t in accepted)
            assert all(t["active_invoice_check"] == "duplicate" for t in rejected)
            report = detail["risk_report"] or {}
            fields = ("rule_id", "upload_index", "action", "reserved_amount", "current_amount",
                      "observed", "limit", "difference")
            case = {
                "accepted": [[t["upload_index"], t["invoice_data"]["invoice_type"], t["invoice_data"]["amount"]]
                             for t in accepted],
                "rejected": [[t["upload_index"], t["amount"], t["rule_id"], t["category"]] for t in rejected],
                "amount": detail["total_amount"],
                "risks": [{k: item[k] for k in fields if item.get(k) is not None} for item in report.get("items", [])],
                "chain": [node["id"] for node in detail["approval_chain"] or []],
                "steps": [],
            }
            # 作用：每次操作后读取落库记录，消息按投递顺序仅保留事件与演示角色。
            for index, (actor, action) in enumerate([(owner, "submit"), *actions]):
                if action != "submit":
                    headers = sign_in(client, server, actor)
                    body = {"comment": "请补充说明" if action == "return" else "已核实"}
                    if action != "pay":
                        body["action"] = action
                    url = path + ("/pay" if action == "pay" else "/decide")
                    detail = client.post(url, headers=headers, json=body).raise_for_status().json()
                state = storage.get_request(rid)
                assert state["invoice_input"]["employee_id"] == owner
                assert state["process_status"] == detail["status"]
                assert state.get("total_amount") == detail["total_amount"] == case["amount"]
                records = storage.list_approval_records(rid)
                assert [(r["actor"], r["decision"]) for r in records] == actions[:index]
                payments = sum(r["decision"] == "pay" for r in records)
                assert state.get("payment") == detail["payment"]
                assert bool(detail["payment"]) == bool(payments)
                messages = [f"{event}/{recipient}" for event, recipient in db.execute(
                    "SELECT event, recipient FROM inbox WHERE request_id=? ORDER BY trace_id", (rid,))]
                assert len(storage.list_messages(rid)) == len(messages)
                # 业务：直报即使携带旧申请号也不能绑定申请或产生占用。
                budget = None
                if data.get("mode") == "direct":
                    assert not detail["advance_application"]
                    assert not db.execute("SELECT 1 FROM advance_reservations WHERE request_id=?", (rid,)).fetchone()
                else:
                    assert detail["advance_application"]["app_id"] == data["app_id"]
                    sign_in(client, server, owner)
                    apps = client.get("/api/advances").raise_for_status().json()
                    linked = next(a for a in apps if a["app_id"] == data["app_id"])
                    budget = [linked["reserved_amount"], linked["remaining_amount"]]
                metrics = overview()["metrics"]
                case["steps"].append([
                    actor, action, detail["status"], detail["current_step"], budget,
                    metrics["approved"], metrics["paid"], messages, len(storage.list_emails(rid)), payments,
                ])
            if detail["return_reason"]:
                case["return_reason"] = detail["return_reason"]["category"]
            return rid, case

        # 业务：先跑固定四票，避免后续付款影响与浏览器共用的看板基线。
        files = [("files", ticket(directory, i)["file"]) for i in range(4)]
        pay = ("3001", "pay")
        _, result["four"] = submit("1001", files, {"app_id": manifest["app_id"]},
                                   [("2001", "approve"), ("4001", "approve"), pay])
        headers = sign_in(client, server, "1002")
        linked = client.post("/api/advance", headers=headers, json=advance()).raise_for_status().json()
        data = {"app_id": linked["app_id"]}
        approve = [("2003", "approve"), pay]
        single = travel_file(directory, server, directory.name + "-single", "500.00")
        _, result["single"] = submit("1002", single, data, approve)
        direct = travel_file(directory, server, directory.name + "-direct", "112.00")
        _, result["direct"] = submit("1001", direct, {"mode": "direct", "app_id": manifest["app_id"]},
                                     [("2001", "approve"), pay])
        _, result["rejected"] = submit("1002", [files[3]] * 2, {"mode": "direct"}, [])
        assert storage.find_invoice(manifest["tickets"][3]["invoice_no"])["request_id"] == manifest["history_request_id"]

        # 业务：同一申请已占 500 元，原票退回释放，重提 400 元后累计只占 900 元。
        number = directory.name + "-again"
        again = travel_file(directory, server, number, "400.00")
        parent, returned = submit("1002", again, data, [("2003", "return")])
        assert storage.find_invoice(number) is None
        child, resubmitted = submit("1002", again, {**data, "parent_request_id": parent}, approve)
        assert storage.find_invoice(number)["request_id"] == child
        result["resubmit"] = [returned, resubmitted]
        assert storage.model_usage_today() == {"calls": 0, "tokens": 0, "unknown_calls": 0}
    assert sitecustomize.blocked_requests == 0
    with (directory / "baseline.json").open("x", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    replay(BATCHES / sys.argv[1])
