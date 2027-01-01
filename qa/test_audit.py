"""S16-06。PYTEST_DONT_REWRITE 保证失败时不展开临时凭据。"""
import secrets
import shutil
import sqlite3
from contextlib import closing
from datetime import datetime

from fastapi.testclient import TestClient

from app.adapters.storage import SqliteStorage
from app.api.auth import admin_router
from app.api.dashboard import router as dashboard_router
from app.shared.access import ADMIN_ID, LOGIN_FAILURE_LIMIT
from app.shared.analytics import BUSINESS_TZ
from app.shared.audit import list_audit
from qa.test_auth import login
from qa.test_settings import publish_and_restore
from qa.test_organization import ASSIGN, DEPT, DISABLE, role
from qa.test_users import CHANGE, PROFILE, USERS, directory, sign_in

AUDIT = "/api/admin/audit"


def query(client, **params):
    """检查实际返回的字段范围。"""
    response = client.get(AUDIT, params=params)
    assert response.status_code == 200
    data = response.json()
    assert set(data) == {"total", "items", "results", "actions"}
    for row in data["items"]:
        assert set(row) == {"actor", "target", "result", "summary", "time", "source", "bill", "action"}
    return data


def test_permissions_and_parameters(directory):
    app, admin, _, pw = directory
    assert TestClient(app).get(AUDIT + "?page=-1").status_code == 401
    for employee in ("1001", "1002", "2001", "2003", "3001", "4001"):
        client = sign_in(app, employee, pw)
        for url in (AUDIT + "?target=9001&size=100", AUDIT + "?actor=9001&admin=1", USERS, "/api/admin/organization"):
            assert client.get(url).status_code == 403
    assert role(admin, employee, "admin") == 204
    query(client)
    assert role(admin, employee, "admin", False) == 204
    assert client.get(AUDIT).status_code == 403
    marker = secrets.token_hex(12)
    for suffix in ("size=0", "size=101", "page=-1", "page=1&page=2", "page=0", "start=2026-02-30",
                   "end=20260201", "start=2026-01-02&end=2026-01-01", "actor=*", "target=" + "a"*65,
                   "action=" + marker, "result=" + marker, "password=" + marker):
        response = admin.get(AUDIT + "?" + suffix)
        assert response.status_code == 422 and marker not in response.text
    for method in ("post", "put", "delete"):
        assert getattr(admin, method)(AUDIT).status_code == 405
    assert admin.get(AUDIT).headers["cache-control"] == "no-store"


def test_identity_and_organization(directory):
    app, admin, _, pw = directory
    app.include_router(admin_router)
    publish_and_restore(admin)
    # 业务：导出接入身份审计，使用真实财务会话覆盖新增操作类型。
    app.include_router(dashboard_router)
    finance = sign_in(app, "3001", pw)
    assert finance.post("/api/dashboard/export", json={"month": "2027-01", "format": "xlsx"}).status_code == 200
    target, first, second, third = [secrets.token_hex(12) for _ in range(4)]
    url = USERS + "/" + target
    body = dict(PROFILE, employee_id=target, password=first)
    assert admin.post(USERS, json=body).status_code == 204
    assert admin.post(USERS, json=body).status_code == 409
    for _ in range(LOGIN_FAILURE_LIMIT):
        assert login(TestClient(app), second, "1001").status_code == 401
    assert login(TestClient(app), pw, "1001").status_code == 429
    client = sign_in(app, target, first)
    assert client.post(CHANGE, json=dict(current_password=first, password=second)).status_code == 204
    assert sign_in(app, target, second).post("/api/auth/logout").status_code == 204
    assert admin.post(url + "/password", json={"password": third}).status_code == 204
    assert admin.post("/api/admin/sessions/revoke", json={"employee_id": target}).status_code == 200
    assert admin.post(USERS + "/2002/account", json=dict(password=first, manager="2001")).status_code == 204
    for payload in (dict(name="临时部"), dict(current="临时部", name="测试部")):
        assert admin.put(DEPT, json=payload).status_code == 204
    assert admin.post(DISABLE, json={"name": "测试部"}).status_code == 204
    assert admin.put(url, json=dict(PROFILE, dept="销售部", manager="2001")).status_code == 204
    assert role(admin, target, "cashier") == 204
    assert role(admin, target, "cashier", False) == 204
    for enabled in (False, True):
        assert admin.put(url + "/status", json=dict(enabled=enabled)).status_code == 204
    assert role(admin, "1002", "leader") == 204 and role(admin, "1002", "employee", False) == 204
    assert admin.put(ASSIGN, json=dict(role="总经理", employee_id="1002")).status_code == 204
    data = query(admin, size=100)
    rows = data["items"]
    assert {r["action"]: r["target"] for r in rows if r["action"].startswith("policy.")} == {
        "policy.draft": "travel-demo-v1", "policy.publish": "travel-v2", "policy.restore": "travel-v3"}
    assert data["total"] == query(admin)["total"] == len(rows)
    assert {"success", "failed", "limited"} == {r["result"] for r in rows if r["action"] == "login"}
    assert {r["action"] for r in rows} >= set(data["actions"]) - {
        "approve", "approve.review", "approve.final", "return", "void", "pay"}
    assert query(admin, actor=ADMIN_ID, target=target, result="denied")["items"][0]["summary"].startswith("工号已存在")
    assert query(admin, action="user.edit", target=target)["items"][0]["summary"] == "部门 销售部，直属上级 2001"
    assert query(admin, action="assignment.change")["items"][0]["summary"] == "总经理指派变更，原工号 4001"
    assert query(admin, action="department.rename")["items"][0]["summary"] == "部门改名为测试部"
    assert query(admin, action="department.disable")["items"][0]["target"] == "测试部"
    for key, value in [("actor", ADMIN_ID), ("target", target), ("action", "login"), ("result", "limited")]:
        assert query(admin, size=100, **{key: value})["items"] == [r for r in rows if r[key] == value]
    assert not any(s in str(rows) for s in (pw, first, second, third, admin.headers["X-CSRF-Token"], "argon2"))


def test_employee_and_system_identities(directory):
    """工号允许英文。匿名登录失败和初始化命令不应归入同名员工的工号筛选。"""
    app, admin, _, _ = directory
    password = secrets.token_urlsafe(24)
    assert login(TestClient(app), password, secrets.token_hex(12)).status_code == 401
    for employee in ("anonymous", "local-cli", "unknown"):
        assert admin.post(USERS, json=dict(PROFILE, employee_id=employee, password=password)).status_code == 204
        sign_in(app, employee, password)
        events = query(admin, actor=employee)["items"]
        assert [(r["action"], r["result"]) for r in events] == [("login", "success")]
        assert sorted(r["action"] for r in query(admin, target=employee)["items"]) == ["login", "user.create"]
    assert query(admin, action="login", result="failed")["items"][0]["target"] is None
    assert login(TestClient(app), secrets.token_urlsafe(24), "unknown").status_code == 401
    failed = query(admin, action="login", target="unknown", result="failed")["items"]
    assert len(failed) == 1 and failed[0]["actor"] == "@anonymous"
    assert query(admin, action="admin.init")["items"][0]["actor"] == "@local-cli"


def verify_paging(storage):
    """SQLite 和离线 PgStorage 共用跨日、同秒与来源核验。"""
    midnight = int(datetime(2026, 8, 2, tzinfo=BUSINESS_TZ).timestamp())
    # 业务：未登录访问不能命中同名员工的工号，两个存储适配器共用同一判别规则。
    storage.record_audit(midnight - 2 * 86400, "anonymous", "access", "/api/admin/users", "denied", "GET 401")
    assert list_audit(storage, {"actor": "anonymous", "action": "access"}, 1, 10)["total"] == 0
    for i in range(43):
        storage.record_audit(midnight, "9001", "role.grant", f"Q{i}", "success", "授予复核人")
    for delta in (-1, 86399, 86400):
        storage.record_audit(midnight + delta, "9001", "role.grant", "Q0", "success", "授予复核人")
    marker = secrets.token_hex(16)
    record = dict(role="财务出纳", actor="3001", time="2026-08-01T16:00:00Z", comment=marker, decision="pay")
    state = dict(invoice_input={"employee_id": "1001", "original": marker}, payment=record)
    storage.upsert_request("REIM20260802-001", state, "paid", "done", record=record)
    storage.upsert_request("REIM20260802-002", dict(state, payment=dict(record, time="2026-08-02T23:59:59")), "paid", "done")
    storage.record_audit(midnight, marker, "access", "/api/originals/" + marker, "denied", "Cookie=" + marker)
    storage.record_audit(midnight, "9001", "user.edit", "1001", "success", "部门 " + marker + "，直属上级 2001")
    day = dict(start="2026-08-02", end="2026-08-02")
    all_rows = list_audit(storage, dict(day), 1, 100)["items"]
    assert len(all_rows) == 48 and marker not in str(all_rows)
    assert all_rows[0]["time"].endswith("23:59:59") and all_rows[-1]["time"].endswith("00:00:00")
    for size in (7, 10, 20):
        pages = [list_audit(storage, dict(day), p, size) for p in range(1, 10)]
        assert all(p["total"] == 48 for p in pages)
        assert [r for page in pages for r in page["items"]] == all_rows
    assert list_audit(storage, dict(day, actor="9001", target="Q0", result="success", action="role.grant"), 1, 5)["total"] == 2
    paid = list_audit(storage, dict(day, target="1001", action="pay"), 1, 5)["items"]
    assert [r["source"] for r in paid] == ["历史付款快照", "付款实绩"]
    assert all(r["actor"] == "3001" for r in paid)
    assert list_audit(storage, dict(start="2026-08-03", end="2026-08-03"), 1, 5)["total"] == 1
    assert list_audit(storage, dict(start="2026-08-01", end="2026-08-01"), 1, 5)["total"] == 1


def test_upgrade_paging_and_restart(directory):
    app, _, path, _ = directory
    storage = app.state.container.storage
    verify_paging(storage)
    expected = list_audit(storage, {}, 1, 100)
    copy = path.with_name("old-copy.db")
    shutil.copyfile(path, copy)
    with closing(sqlite3.connect(copy)) as db:
        db.execute("DROP INDEX idx_auth_audit_time")
        db.execute("DROP INDEX idx_approval_audit")
    for _ in range(2):
        assert list_audit(SqliteStorage(copy), {}, 1, 100) == expected
    assert list_audit(storage, {}, 1, 100) == expected
