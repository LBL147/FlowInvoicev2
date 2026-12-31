"""S11 独立对账批次。PYTEST_DONT_REWRITE 避免失败时展开会话。"""
import json
import multiprocessing
import secrets
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from qa.org_changes import edit_employee
from scripts.seed_demo import BATCHES, ROOT, configure_demo

OVERVIEW = "/api/dashboard/overview"
DETAILS = "/api/dashboard/details"


def test_dashboard_months_and_scope():
    """跨年、偏移、无时区、旧单、缺失时间、审批与无效关联的口径。"""
    from app.shared.analytics import dashboard

    user = SimpleNamespace(permissions=["dashboard.overview", "dashboard.details", "requests.finance"])
    old = {"process_status": "paid", "invoice_input": {"employee_id": "1001"},
           "invoice_data": {"amount": 10.01}, "payment": {"time": "2025-12-31T16:00:00Z"}}
    rows = [
        old, {**old, "payment": {"time": "2026-01-31T23:59:59.999999"}, "total_amount": 0.02},
        {**old, "payment": {"time": "2025-12-31T15:59:59.999999Z"}},
        {**old, "payment": {"time": "2026-01-31T16:00:00Z"}},
        {**old, "payment": None}, {**old, "payment": {"time": "invalid"}},
        {**old, "advance_application": {"employee_id": "1002"}},
        {**old, "process_status": "approved", "total_amount": 0},
        {**old, "process_status": "in_review", "compliance_checks": [{"passed": False}]},
        {**old, "process_status": "in_review", "risk_report": {"review_count": 0, "notice_count": 2}},
        *({**old, "process_status": s} for s in ("returned", "voided", "pending", "failed")),
    ]
    states = [dict(row, request_id=str(i)) for i, row in enumerate(rows)]
    filters = dict(month="2026-01", dept="未知（旧单）", expense_group="未知（旧单）")
    result = dashboard(states, user, **filters)
    assert result["metrics"] == {"in_review": "20.02", "needs_comment": 1, "approved": "0.00", "paid": "10.03"}
    assert result["categories"] == [{"invoice_type": "未知（旧单）", "amount": "10.03"}]
    assert [m["month"] for m in result["trend"]] == [f"2025-{m:02}" for m in range(8, 13)] + ["2026-01"]
    assert [m["amount"] for m in result["trend"]] == ["0.00"] * 4 + ["10.01", "10.03"]
    paid = dashboard(states, user, metric="paid", **filters)
    assert [row["request_id"] for row in paid["items"]] == ["0", "1"]
    assert paid["total_amount"] == "10.03" and paid["items"][0]["payment_time"] == "2026-01-01T00:00:00+08:00"


def test_dashboard_reconciliation():
    """经正式 CLI 建批，再让新解释器从同一批启动，保留基线及逐时点证据。"""
    name = "s14-api-" + uuid4().hex[:10]
    password = secrets.token_urlsafe(24)
    subprocess.run([sys.executable, "-m", "scripts.seed_demo", "--batch", name, "--with-accounts", "--with-dashboard"],
                   cwd=ROOT, check=True, input=password.encode())
    directory = BATCHES / f"{date.today():%Y%m%d}-{name}"
    process = multiprocessing.get_context("spawn").Process(target=check_dashboard, args=(directory, password))
    process.start()
    process.join()
    assert process.exitcode == 0, directory


def check_dashboard(directory, password):
    """在隔离 SQLite 与真实业务会话上同时验证 A02、D01、C05。"""
    configure_demo(directory)
    from fastapi.testclient import TestClient

    from app.core.money import to_money
    from app.main import app
    from app.shared.access import ROLE_PERMISSIONS

    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    samples = manifest["dashboard_samples"]
    previous = samples["previous"]["request_id"]
    cross = samples["cross_month"]["request_id"]
    month = manifest["date"][:7]
    last = (date.fromisoformat(month + "-01") - timedelta(days=1)).isoformat()[:7]
    report = {"batch": directory.name, "app_id": manifest["app_id"], "samples": samples, "access": {}, "stages": []}

    def login(employee):
        """切换真实账号，写入使用新会话的 CSRF。"""
        auth = client.post("/api/auth/login", json={"username": employee, "password": password}).raise_for_status()
        return {"X-CSRF-Token": auth.json()["csrf_token"]}

    def get(path, **params):
        """所有看板结果禁止缓存。"""
        response = client.get(path, params=params).raise_for_status()
        assert response.headers["cache-control"] == "no-store"
        return response.json()

    def reconcile(**filters):
        """逐页核对全部指标、分类与完整明细，额外请求末页之后的空页。"""
        overview = get(OVERVIEW, **filters)
        assert overview["as_of"].endswith("+08:00") and overview["drilldown_metrics"] == ["approved", "paid"]
        assert sum(to_money(c["amount"]) for c in overview["categories"]) == to_money(overview["metrics"]["paid"])
        assert overview["trend"][-1] == {"month": overview["month"], "amount": overview["metrics"]["paid"]}
        pages = {}
        for metric in overview["drilldown_metrics"]:
            all_rows = get(DETAILS, metric=metric, **filters)
            assert all_rows["total_amount"] == overview["metrics"][metric]
            rows = []
            checks = []
            for page in range(1, all_rows["total"] + 2):
                part = get(DETAILS, metric=metric, page=page, page_size=1, **filters)
                assert (part["total"], part["total_amount"]) == (all_rows["total"], all_rows["total_amount"])
                assert len(part["items"]) == int(page <= part["total"])
                rows.extend(part["items"])
                checks.append([page, part["total"], part["total_amount"], [r["request_id"] for r in part["items"]]])
            assert rows == all_rows["items"] and len({r["request_id"] for r in rows}) == all_rows["total"]
            assert sum(to_money(r["amount"]) for r in rows) == to_money(all_rows["total_amount"])
            assert all(r["status"] == metric for r in rows)
            pages[metric] = {**all_rows, "one_per_page": checks}
        return {"overview": overview, "details": pages}

    def snapshot(stage, review, approved, paid, reserved):
        """每次从同一出纳范围读存量及付款流量，另由员工重读实时余额。"""
        login("3001")
        result = reconcile(month=month)
        metrics = result["overview"]["metrics"]
        assert metrics == {"in_review": review, "approved": approved, "paid": paid,
                           "needs_comment": int(review == "2000.00")}
        past = get(OVERVIEW, month=last)["metrics"]
        assert past == {**metrics, "paid": "260.00"}
        login("1001")
        advance, = get("/api/advances")
        assert advance["app_id"] == manifest["app_id"] and advance["estimated_amount"] == 1800
        assert (advance["reserved_amount"], advance["remaining_amount"]) == (reserved, 1800 - reserved)
        ledger = db.execute("SELECT request_id, amount FROM advance_reservations WHERE app_id=?",
                            (advance["app_id"],)).fetchall()
        assert ledger == ([(rid, 2000)] if reserved else [])
        report["stages"].append({"stage": stage, **result, "reserved": reserved, "remaining": 1800 - reserved,
                                 "ledger": ledger})
        return result

    with TestClient(app) as client, closing(sqlite3.connect(directory / "flowinvoice.db")) as db:
        # 业务：伪造身份与部门不能赋予额外权限，管理层即使已审批也不可下钻。
        for employee in (None, "1001", "1002", "2001", "2003", "4001", "3001"):
            if employee:
                login(employee)
            codes = [client.get(OVERVIEW, params={"dept": "销售部"}).status_code]
            codes += [client.get(DETAILS, params={"metric": key, "dept": "销售部", "expense_group": "travel"}).status_code
                      for key in ("approved", "paid", "in_review", "needs_comment")]
            report["access"][employee or "anonymous"] = codes
            if employee == "4001":
                assert codes == [200, 403, 403, 403, 403]
                overview = get(OVERVIEW)
                assert overview["drilldown_metrics"] == [] and "request_id" not in json.dumps(overview)
                assert client.get("/api/requests/" + previous).status_code == 404
            elif employee == "3001":
                assert codes == [200, 200, 200, 403, 403]
            else:
                assert codes == ([403] * 5 if employee else [401] * 5)
                assert client.get(OVERVIEW + "?employee_id=3001").status_code in (401, 403, 422)
        for query in ("month=2026-13", "month=2026-1", "actor=4001", "employee_id=1001", "dept="):
            assert client.get(OVERVIEW + "?" + query).status_code == 422
        for query in ("metric=unknown", "metric=paid&page_size=101", "metric=paid&page=0", "metric=paid&scope=all"):
            assert client.get(DETAILS + "?" + query).status_code == 422

        # 作用：同一会话撤销任一必要权限后，服务端必须立即拒绝明细。
        for permission in ("dashboard.overview", "dashboard.details", "requests.finance"):
            with patch.dict(ROLE_PERMISSIONS, cashier=ROLE_PERMISSIONS["cashier"] - {permission}):
                assert client.get(DETAILS + "?metric=paid&dept=研发部").status_code == 403
        storage = app.state.container.storage
        created, = db.execute("SELECT created_at FROM requests WHERE request_id=?", (cross,)).fetchone()
        assert created[:7] == last and len(storage.get_request(cross)["tickets"]) == 3
        assert [r["decision"] for r in storage.list_approval_records(cross)] == ["approve", "approve", "pay"]
        before = reconcile(month=last, dept="研发部", expense_group="travel")
        after = reconcile(month=month, dept="研发部", expense_group="travel")
        for view, target, amount in ((before, previous, "260.00"), (after, cross, "2000.00")):
            item, = view["details"]["paid"]["items"]
            assert (item["request_id"], item["amount"]) == (target, amount)
        assert before["details"]["paid"]["items"][0]["payment_time"].endswith("23:59:59+08:00")
        assert after["details"]["paid"]["items"][0]["payment_time"] == month + "-01T00:00:00+08:00"
        assert [m["amount"] for m in after["overview"]["trend"]] == ["0.00"] * 4 + ["260.00", "2000.00"]
        assert reconcile(expense_group="office")["details"]["paid"]["total"] == 0
        assert reconcile(dept="不存在")["overview"]["categories"] == []
        report["months"] = [before, after]
        baseline = snapshot("提交前", "0.00", "0.00", "2260.00", 0)
        assert baseline["overview"] == {**manifest["baseline"], "as_of": baseline["overview"]["as_of"]}

        files = [("files", (t["file"], (directory / "tickets" / t["file"]).read_bytes())) for t in manifest["tickets"]]
        owner = login("1001")
        detail = client.post("/api/reimburse", headers=owner, files=files,
                             data={"mode": "advance", "app_id": manifest["app_id"]}).raise_for_status().json()
        rid = detail["request_id"]
        path = "/api/requests/" + rid
        assert detail["total_amount"] == 2000 and len(detail["tickets"]) == 3 and len(detail["rejected"]) == 1
        assert to_money(detail["rejected"][0]["amount"]) == 260 and detail["risk_report"]["review_count"] == 2
        report.update(request_id=rid, accepted=3, rejected=1, review_count=2)
        # 业务：同一单的住宿超限和预算超额各有条款，不能把两项相加扣款。
        query = {"request_id": rid, "online": False}
        risk = client.post("/api/assistant/finance", headers=owner, json={
            **query, "scope": "request", "question": "异常原因",
        }).raise_for_status().json()
        assert risk["mode"] == "rules"
        clauses = {c["ref"]: c for c in risk["citations"] if c["kind"] == "clause"}
        assert set(clauses) == {"差旅费:3.2 住宿费限额", "差旅演示补充条款:累计预算与特批"}
        # 作用：用独立的中文预期核验两条 API 的来源、展示标题和正文，防止文件名乱码被原样透传。
        for question, ref, excerpt, amount in (
            ("住宿超多少？", "差旅费:3.2 住宿费限额", "普通员工不超过 300 元/晚", "150.00"),
            ("预算超多少？", "差旅演示补充条款:累计预算与特批", "超过申请预估金额时须批注", "200.00"),
        ):
            answer = client.post("/api/assistant/ask", headers=owner,
                                 json={**query, "question": question}).raise_for_status().json()
            citation, = [c for c in answer["citations"] if c["kind"] == "clause"]
            assert citation == clauses[ref] and citation["label"] == ref and excerpt in citation["excerpt"]
            assert answer["mode"] == "rules" and ref in answer["answer"]
            assert f"超额 {amount} 元" in answer["answer"] and answer["answer"] in risk["answer"]
        report["assistant_clauses"] = sorted(clauses)
        snapshot("提交", "2000.00", "0.00", "2260.00", 0)
        for employee, stage, repeat in (("2001", "复核", 403), ("4001", "终审", 200), ("3001", "模拟付款", 403)):
            headers = login(employee)
            if employee == "2001":
                # 业务：复核人从审核总结和待办通知看到的政策来源均须能读出原中文标题。
                review = get(path)
                refs = {hit["clause_id"] for hit in review["policy_basis"] if hit["source"] == "差旅费"}
                expected = {"差旅费:3.1 城市间交通费标准", "差旅费:3.5 报销管理"}
                assert expected <= refs
                for ref in expected:
                    assert ref in review["summary"] and any(ref in m["content"] for m in review["messages"])
                report["review_clauses"] = sorted(expected)
            paying = employee == "3001"
            endpoint = path + ("/pay" if paying else "/decide")
            body = {"comment": stage + "核对通过"}
            if not paying:
                body["action"] = "approve"
            codes = [client.post(endpoint, headers=headers, json=body).status_code for _ in range(2)]
            assert codes == [200, repeat]
            if employee == "4001":
                assert client.get(DETAILS + "?metric=approved").status_code == 403
            current = snapshot(stage, "2000.00" if employee == "2001" else "0.00",
                               "2000.00" if employee == "4001" else "0.00",
                               "4260.00" if paying else "2260.00", 0 if employee == "2001" else 2000)
            report["stages"][-1]["responses"] = codes
        records = storage.list_approval_records(rid)
        report["actions"] = [[r["actor"], r["decision"]] for r in records]
        assert report["actions"] == [["2001", "approve"], ["4001", "approve"], ["3001", "pay"]]
        # 作用：末次 snapshot 已切回申请人，核对本人所见的付款结果。
        assert get(path)["status"] == "paid"
        login("3001")
        # 业务：员工调岗后按提交时的部门核对，原单归属与财务分类都不能漂移。
        with edit_employee(storage, "1001", dept="研发部"):
            sales = reconcile(dept="销售部", expense_group="travel")
        assert {r["request_id"] for r in sales["details"]["paid"]["items"]} == {rid, manifest["history_request_id"]}
        assert {r["invoice_type"]: r["amount"] for r in sales["overview"]["categories"]} == {
            "打车行程单": "260.00", "火车票": "528.50", "机票": "1021.50", "酒店发票": "450.00"}
        assert get(path)["status"] == "paid" and "object_key" not in json.dumps(current)
        report["sales"] = sales
        # 作用：只在此新批追加历史单与错挂反例，验证通过存储、路由、权限的旧版回退。
        legacy = {"request_id": "LEGACY-001", "process_status": "paid", "invoice_input": {"employee_id": "1001"},
                  "invoice_data": {"amount": 37.21}, "payment": {"time": month + "-01T00:00:00"}}
        storage.upsert_request(legacy["request_id"], legacy, "paid", "done")
        invalid = dict(legacy, request_id="MISMATCH-002", advance_application={"employee_id": "1002"})
        storage.upsert_request(invalid["request_id"], invalid, "paid", "done")
        unknown = reconcile(dept="未知（旧单）")
        assert unknown["overview"]["categories"] == [{"invoice_type": "未知（旧单）", "amount": "37.21"}]
        old_row, = unknown["details"]["paid"]["items"]
        assert old_row["request_id"] == legacy["request_id"] and old_row["expense_group"] == "未知（旧单）"
        assert client.get("/api/requests/MISMATCH-002").status_code == 404
        report["legacy"] = unknown
        output = ROOT / "output/playwright/s14" / directory.name
        output.mkdir(parents=True, exist_ok=False)
        with (output / "reconciliation.json").open("x", encoding="utf-8") as file:
            json.dump(report, file, ensure_ascii=False, indent=2)
