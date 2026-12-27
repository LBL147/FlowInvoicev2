"""S03 业务入口与会话绑定。PYTEST_DONT_REWRITE 防止断言展开凭据。"""
import json
import secrets
from datetime import date
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo import configure_demo, seed_batch


@pytest.fixture(scope="module")
def server(api_batch):
    """只在新批次启动完整应用，演示口令仅保存在当前进程。"""
    configure_demo(api_batch)
    password = secrets.token_urlsafe(24)
    with patch("scripts.seed_demo.read_demo_password", return_value=password):
        seed_batch(api_batch, date.today(), with_accounts=True)
    from app.main import app

    manifest = json.loads((api_batch / "manifest.json").read_text(encoding="utf-8"))
    with TestClient(app) as client:
        yield client, password, manifest


@pytest.fixture
def client(server):
    """各用例从匿名状态开始，登录后沿用真实 Cookie。"""
    browser, _, _ = server
    browser.cookies.clear()
    return browser


def sign_in(client, server, employee):
    """业务请求只提交本次登录获得的 CSRF 请求头。"""
    response = client.post("/api/auth/login", json={"username": employee, "password": server[1]})
    assert response.status_code == 200
    return {"X-CSRF-Token": response.json()["csrf_token"]}


def ticket(api_batch, index=0):
    """从本批清单读取真实 TXT，独立覆盖单文件 multipart 入口。"""
    path = sorted((api_batch / "tickets").iterdir())[index]
    return {"file": (path.name, path.read_bytes())}


def advance():
    """生成当天有效的申请，不指定默认员工。"""
    day = date.today().isoformat()
    return {"start_date": day, "end_date": day, "estimated_amount": 800, "purpose": "研发出差"}


def test_protected_routes(client, server, api_batch):
    """全部读写匿名拒绝，五个业务写入口都拒绝缺失、错误及跨会话令牌。"""
    history = server[2]["history_request_id"]
    detail = f"/api/requests/{history}"
    job = f"/api/submissions/{history}"
    reads = ["/api/requests", detail, detail + "/originals/sample", "/api/advances", "/api/submissions", job]
    writes = {
        "/api/advance": {"json": advance()},
        "/api/reimburse": {"files": ticket(api_batch)},
        detail + "/decide": {"json": {"action": "approve"}},
        detail + "/pay": {"json": {}},
        job + "/retry": {},
    }
    for path in reads:
        assert client.get(path).status_code == 401, path
    for path, payload in writes.items():
        assert client.post(path, **payload).status_code == 401, path
    previous = sign_in(client, server, "1001")
    sign_in(client, server, "1001")
    for headers in ({}, {"X-CSRF-Token": secrets.token_hex()}, previous):
        for path, payload in writes.items():
            response = client.post(path, headers=headers, **payload)
            assert response.status_code == 403 and "CSRF" in response.json()["detail"], path


def test_expired_and_logged_out(client, server):
    """A01 正常详情到过期和注销，旧 Cookie 重放无法读取或写入。"""
    from app.api.auth import SESSION_COOKIE

    path = "/api/requests/" + server[2]["history_request_id"]
    headers = sign_in(client, server, "1001")
    token = client.cookies[SESSION_COOKIE]
    assert client.get(path).status_code == 200
    expires = client.get("/api/auth/me").json()["expires_at"]
    with patch("app.shared.access.time", return_value=expires):
        assert client.get(path).status_code == 401
        assert client.post("/api/advance", json=advance(), headers=headers).status_code == 401
    assert client.post("/api/auth/logout", headers=headers).status_code == 204
    client.cookies.set(SESSION_COOKIE, token, path="/api")
    assert client.get(path).status_code == 401


def test_identity_conflicts(client, server, api_batch):
    """冲突在查单、写申请、存文件之前拒绝，重复表单项不能掩盖伪造身份。"""
    headers = sign_in(client, server, "1002")
    before = client.get("/api/advances").json()
    uploads = set((api_batch / "uploads").iterdir())
    objects = set((api_batch / "objects").iterdir())
    forged = {**advance(), "employee_id": "1001"}
    assert client.post("/api/advance", json=forged, headers=headers).status_code == 403
    assert client.post("/api/advance", json={**advance(), "employee_id": None}, headers=headers).status_code == 403
    for employee in ("1001", "", ["1001", "1002"]):
        response = client.post("/api/reimburse", headers=headers, files=ticket(api_batch),
                               data={"employee_id": employee})
        assert response.status_code == 403
    assert client.get("/api/advances").json() == before
    assert set((api_batch / "uploads").iterdir()) == uploads
    assert set((api_batch / "objects").iterdir()) == objects
    assert client.post("/api/submissions/missing/retry?actor=1001", headers=headers).status_code == 403
    # 业务：当前工号一致也须具备相应动作权限。
    assert client.post("/api/requests/missing/pay", headers=headers, json={}).status_code == 403
    assert client.post("/api/requests/missing/decide", headers=headers, json={"action": "approve"}).status_code == 403
    cashier = sign_in(client, server, "3001")
    assert client.post("/api/advance", headers=cashier, json=advance()).status_code == 403
    assert client.post("/api/reimburse", headers=cashier, files=ticket(api_batch)).status_code == 403
    assert client.post("/api/submissions/missing/retry", headers=cashier).status_code == 403


def test_matching_legacy_identity(client, server):
    """旧 JSON 写入仍允许带当前工号，混入另一个操作者时必须拒绝。"""
    headers = sign_in(client, server, "1001")
    body = {**advance(), "employee_id": "1001"}
    conflict = client.post("/api/advance", headers=headers, json={**body, "actor": "1002"})
    assert conflict.status_code == 403
    result = client.post("/api/advance", headers=headers, json=body).raise_for_status().json()
    assert result["employee_id"] == "1001"


def test_session_writes(client, server, api_batch):
    """非默认员工申请和上传，拒绝冒名审批和付款，核对真实记录与同源原件。"""
    headers = sign_in(client, server, "1002")
    created = client.post("/api/advance", headers=headers, json=advance()).raise_for_status().json()
    assert created["employee_id"] == "1002"
    files = ticket(api_batch)
    response = client.post("/api/reimburse", headers=headers, files=files, data={"app_id": created["app_id"]})
    assert response.status_code == 200
    result = response.json()
    assert result["advance_application"]["app_id"] == created["app_id"]
    meta = result["tickets"][0]["invoice_input"]
    assert meta["employee_id"] == "1002"
    path = "/api/requests/" + result["request_id"]
    original = client.get(path + "/originals/" + meta["object_key"])
    assert original.content == files["file"][1] and original.headers["cache-control"] == "no-store"

    decision = {"action": "approve", "comment": "核对通过"}
    other = sign_in(client, server, "2003")
    assert client.post(path + "/decide", headers=other, json={**decision, "actor": "2001"}).status_code == 403
    assert client.post(path + "/decide", headers=other, json=decision).status_code == 403
    reviewer = sign_in(client, server, "2001")
    assert client.post(path + "/decide", headers=reviewer, json={**decision, "actor": "2003"}).status_code == 403
    assert client.get(path).json()["status"] == "in_review"
    approved = client.post(path + "/decide", headers=reviewer, json=decision).raise_for_status().json()
    assert approved["decision"]["actor"] == "2001" and approved["status"] == "approved"
    replay = client.post(path + "/decide", headers=reviewer, json={**decision, "actor": "2001"})
    assert replay.status_code == 200 and len(replay.json()["approval_records"]) == 1
    assert client.post(path + "/pay", headers=reviewer, json={"actor": "3001"}).status_code == 403
    cashier = sign_in(client, server, "3001")
    assert client.post(path + "/pay", headers=cashier, json={"actor": "1002"}).status_code == 403
    assert client.get(path).json()["payment"] is None
    paid = client.post(path + "/pay", headers=cashier, json={"actor": "3001", "comment": "模拟付款"}).raise_for_status().json()
    assert paid["payment"]["actor"] == "3001"
    assert [item["actor"] for item in paid["approval_records"]] == ["2001", "3001"]


def test_async_and_retry(client, server, api_batch, monkeypatch):
    """真实任务行、202、重试和轮询，只隔离队列投递，进程内执行原 Celery 任务。"""
    from app.api import reimburse, service
    from app.tasks import submit_task

    headers = sign_in(client, server, "1001")
    monkeypatch.setattr(reimburse, "ASYNC_ENABLED", True)
    monkeypatch.setattr(service, "ASYNC_ENABLED", True)
    container = client.app.state.container
    monkeypatch.setattr(submit_task, "_container", container)
    queued = []
    monkeypatch.setattr(submit_task.process_submission, "delay", queued.append)
    response = client.post("/api/reimburse", headers=headers, files=ticket(api_batch, 1), data={"mode": "direct"})
    assert response.status_code == 202
    request_id = response.json()["request_id"]
    path = f"/api/submissions/{request_id}"
    assert queued == [request_id] and client.get(path).json()["status"] == "pending"
    assert container.storage.get_submission(request_id)["snapshot"][0]["employee_id"] == "1001"
    # 作用：模拟队列耗尽重试次数，重新投递后由原任务领取同一快照。
    container.storage.update_submission(request_id, status="failed", attempts=3)
    assert client.post(path + "/retry").status_code == 403
    assert client.get(path).json()["status"] == "failed"
    assert client.post(path + "/retry", headers=headers).json()["status"] == "pending"
    assert queued == [request_id, request_id]
    submit_task.process_submission.run(request_id)
    assert client.get(path).json()["status"] == "succeeded"
    detail = client.get("/api/requests/" + request_id).raise_for_status().json()
    assert detail["tickets"][0]["invoice_input"]["employee_id"] == "1001"
    assert detail["status"] == "in_review"
