"""用户管理专项。PYTEST_DONT_REWRITE 防止断言回显凭据。"""
import secrets
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.adapters.storage import SqliteStorage
from app.api.users import UserConflict, handle_user_conflict, router
from app.shared.access import ADMIN_ID
from qa.test_auth import ME, build_test_app, create_batch, login

USERS = "/api/admin/users"
CHANGE = "/api/auth/password"
PROFILE = dict(name="测试员工", dept="研发部", manager="2003", email=None, grade="普通员工")


def sign_in(app, employee, password):
    """独立客户端模拟不同设备。"""
    client = TestClient(app)
    response = login(client, password, employee)
    assert response.status_code == 200
    client.headers.update({"X-CSRF-Token": response.json()["csrf_token"]})
    return client


@pytest.fixture
def directory():
    """隔离新批次，不读取默认库及配置。"""
    path = create_batch() / "flowinvoice.db"
    pw, admin_pw = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    app = build_test_app(SqliteStorage(path), pw)
    app.add_exception_handler(UserConflict, handle_user_conflict)
    app.include_router(router)
    assert app.state.container.access.initialize_admin(admin_pw) == "created"
    return app, sign_in(app, ADMIN_ID, admin_pw), path, pw


def test_user_lifecycle(directory):
    """正常路径跨重启验证组织、凭据、会话和审计粒度。"""
    app, admin, path, demo = directory
    target = secrets.token_hex(5)
    url = USERS + "/" + target
    first, second, third = [secrets.token_urlsafe(24) for _ in range(3)]
    body = dict(PROFILE, employee_id=target, password=first)
    assert admin.post(USERS, json=body).status_code == 204
    assert admin.post(USERS, json=body).status_code == 409
    assert admin.put(url, json=dict(PROFILE, name="新姓名", dept="销售部", manager="2001")).status_code == 204
    response = admin.get(USERS, params=dict(employee_id=target[:5], name="新姓", dept="销售部", status="enabled"))
    items = response.json()["items"]
    assert len(items) == 1 and items[0]["id"] == target and items[0]["manager"] == "2001"
    assert not admin.get(USERS, params={"name": "新姓名", "status": "disabled"}).json()["items"]
    assert not any(key in response.text for key in ("password", "hash", "token", "cookie", first))
    one, two = [sign_in(app, target, first) for _ in range(2)]
    assert one.get(ME).json()["roles"] == ["employee"]
    for current, password in [(first, first), (second, third)]:
        assert one.post(CHANGE, json=dict(current_password=current, password=password)).status_code == 409
    assert one.post(CHANGE, json=dict(current_password=first, password=second)).status_code == 204
    assert one.get(ME).status_code == two.get(ME).status_code == 401
    assert login(TestClient(app), first, target).status_code == 401
    old = sign_in(app, target, second)
    assert admin.post(url + "/password", json={"password": third}).status_code == 204
    assert old.get(ME).status_code == 401 and login(TestClient(app), second, target).status_code == 401
    live = sign_in(app, target, third)
    assert admin.put(url + "/status", json={"enabled": False}).status_code == 204
    assert live.get(ME).status_code == 401 and login(TestClient(app), third, target).status_code == 401
    storage = SqliteStorage(path)
    restarted = build_test_app(storage, demo)
    assert not storage.get_account(target)["enabled"] and storage.get_employee(target)["name"] == "新姓名"
    assert admin.put(url + "/status", json={"enabled": True}).status_code == 204
    assert live.get(ME).status_code == old.get(ME).status_code == 401
    assert sign_in(restarted, target, third).get(ME).json()["dept"] == "销售部"
    with storage._identity_db() as execute:
        rows = [dict(r) for r in execute("SELECT * FROM auth_audit")]
    changes = [(r["action"], r["actor"]) for r in rows
               if r["target"] == target and r["action"] != "login" and r["result"] == "success"]
    assert any(r["target"] == target and r["result"] == "denied" for r in rows)
    assert sorted(changes) == sorted([("user." + op, ADMIN_ID) for op in ("create", "edit", "reset", "disable", "enable")]
                                     + [("password.change", target)])
    assert not any(value in str(rows) for value in (first, second, third, demo, "argon2", "csrf", "token_digest"))


def test_open_existing_and_reject_invalid(directory):
    """已有档案只开户一次。不允许越权赋角、未知部门、重复登录名和无效首审。"""
    app, admin, _, _ = directory
    storage = app.state.container.storage
    pw = secrets.token_urlsafe(24)
    before = storage.get_employee("2002")
    url = USERS + "/2002/account"
    assert admin.get(USERS, params={"status": "unopened"}).json()["items"][0]["id"] == "2002"
    body = dict(password=pw, manager="2001")
    assert admin.post(url, json=body).status_code == 204
    assert admin.post(url, json=body).status_code == 409
    assert storage.get_employee("2002") == dict(before, manager="2001")
    assert sign_in(app, "2002", pw).get(ME).json()["roles"] == ["employee"]
    target = secrets.token_hex(6)
    for fields in (dict(dept="无此部门"), dict(manager="1001"), dict(manager="2002"), dict(manager=target),
                   dict(name=" "), dict(email="bad"), dict(roles=["admin"]), dict(password=" " * 14),
                   dict(password=pw[:9]), dict(employee_id="2002")):
        response = admin.post(USERS, json={**PROFILE, "employee_id": target, "password": pw, **fields})
        assert response.status_code in (409, 422) and pw[:9] not in response.text
    assert not storage.get_employee(target)
    assert admin.put(USERS + "/2001", json=dict(PROFILE, manager="2001")).status_code == 409
    assert admin.put(USERS + f"/{ADMIN_ID}/status", json={"enabled": False}).status_code == 409
    with storage._identity_db() as execute:
        execute("UPDATE auth_accounts SET login_name=? WHERE employee_id='2002'", (target,))
    assert admin.post(USERS, json=dict(PROFILE, employee_id=target, password=pw)).status_code == 409
    assert not storage.get_employee(target)


def test_user_boundaries(directory):
    """六个旧身份逐个尝试全部管理路由，缺 CSRF 和冒充他人改密均拒绝。"""
    app, admin, _, demo = directory
    password = secrets.token_urlsafe(24)
    assert admin.post(USERS + f"/{ADMIN_ID}/password", json={"password": password}).status_code == 409
    create = dict(PROFILE, employee_id=secrets.token_hex(6), password=password)
    for employee in ("1001", "1002", "2001", "2003", "3001", "4001"):
        client = sign_in(app, employee, demo)
        assert client.get(USERS).status_code == 403
        assert client.post(USERS, json=create).status_code == 403
        assert client.put(USERS + "/1001", json=PROFILE).status_code == 403
        assert client.post(USERS + "/2002/account", json=dict(password=password, manager="2001")).status_code == 403
        assert client.put(USERS + "/1001/status", json=dict(enabled=False)).status_code == 403
        assert client.post(USERS + "/1001/password", json=dict(password=password)).status_code == 403
        response = client.post(CHANGE, json=dict(employee_id=ADMIN_ID, current_password=demo, password=password))
        assert response.status_code == 422 and demo not in response.text and password not in response.text
        client.headers.pop("X-CSRF-Token")
        assert client.post(CHANGE, json=dict(current_password=demo, password=password)).status_code == 403
    admin.headers.pop("X-CSRF-Token")
    assert admin.post(USERS, json=create).status_code == 403
    assert TestClient(app).get(USERS).status_code == 401


def test_last_active_admin(directory):
    """仅测试夹具准备第二位管理员。并发停用时至少保留一名可用管理员。"""
    app, admin, path, _ = directory
    storage = app.state.container.storage
    second, password = secrets.token_hex(6), secrets.token_urlsafe(24)
    assert admin.post(USERS, json=dict(PROFILE, employee_id=second, password=password)).status_code == 204
    with storage._identity_db() as execute:
        execute("UPDATE account_roles SET role_code='admin' WHERE employee_id=?", (second,))
    other = sign_in(app, second, password)

    def disable(pair):
        client, target = pair
        return client.put(f"{USERS}/{target}/status", json={"enabled": False}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = pool.map(disable, [(admin, ADMIN_ID), (other, second)])
        assert sorted(results) == [204, 409]
    after = SqliteStorage(path)
    assert sum(after.get_account(key)["enabled"] for key in (ADMIN_ID, second)) == 1


def test_in_flight_and_history(directory):
    """首审、未来终审、付款人保护到办结，历史数据不随调岗修改。"""
    app, admin, _, _ = directory
    storage = app.state.container.storage
    chain = [{"id": "2001"}, {"id": "4001"}]
    for status, step, protected in (("in_review", "review", ["2001", "4001", "3001"]),
                                    ("in_review", "leader_decision", ["4001", "3001"]),
                                    ("approved", "done", ["3001"])):
        state = dict(approval_chain=chain, current_step=step, process_status=status)
        storage.upsert_request("test", state, status, step)
        for employee in protected:
            url = USERS + "/" + employee
            assert admin.put(url + "/status", json=dict(enabled=False)).status_code == 409
            assert admin.put(url, json=dict(PROFILE, manager=None)).status_code == 409
        assert storage.get_request("test") == state
    state["process_status"] = "paid"
    storage.upsert_request("test", state, "paid", "done")
    assert admin.put(USERS + "/3001/status", json=dict(enabled=False)).status_code == 204
    assert storage.get_request("test") == state


def test_transaction_and_parallel_guards(directory):
    """审计失败全部回滚，并发开户仅成功一次，旧验密结果不可用于签发。"""
    app, admin, _, demo = directory
    storage = app.state.container.storage
    live = sign_in(app, "1001", demo)
    target, pw = secrets.token_hex(5), secrets.token_urlsafe(24)
    body = dict(PROFILE, employee_id=target, password=pw)
    reset = USERS + "/1001/password"
    with patch("app.adapters.auth_storage._audit", side_effect=RuntimeError("audit unavailable")):
        with pytest.raises(RuntimeError):
            admin.post(USERS, json=body)
        with pytest.raises(RuntimeError):
            admin.post(reset, json={"password": pw})
        with pytest.raises(RuntimeError):
            admin.put(USERS + "/1001/status", json=dict(enabled=False))
    assert live.get(ME).status_code == 200 and not storage.get_employee(target)
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: admin.post(USERS, json=body).status_code, range(2))) == [204, 409]
    old = storage.get_account("1001")["password_hash"]
    assert admin.post(reset, json={"password": pw}).status_code == 204
    assert not storage.create_session(secrets.token_hex(32), "1001", 9999999999, "", 1, old)
