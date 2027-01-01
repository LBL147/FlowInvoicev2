"""S02 会话契约。PYTEST_DONT_REWRITE 避免断言失败时打印凭据和响应内容。"""
import hashlib
import multiprocessing
import secrets
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from app.adapters.storage import SqliteStorage
from app.api.auth import SESSION_COOKIE, handle_validation_error, router
from app.shared.access import SESSION_SECONDS, AccessService
from scripts.seed_demo import BATCHES, configure_demo, seed_batch

LOGIN = "/api/auth/login"
ME = "/api/auth/me"
LOGOUT = "/api/auth/logout"


def create_batch() -> Path:
    """仅创建新的测试目录，保留每次结果，避免连接默认业务库。"""
    directory = BATCHES / f"{date.today():%Y%m%d}-s02-{uuid4().hex[:10]}"
    directory.mkdir(parents=True, exist_ok=False)
    return directory


def build_test_app(storage, password):
    """通过注入指定库复用真实路由和组织初始化，避免触发其他业务的启动副作用。"""
    from app.adapters.mock_oa import MockUserProvider
    from app.adapters.org import load_org_data
    from app.core.config import POLICY_DIR
    from app.shared.policies.loader import PolicyLoader

    app = FastAPI()
    app.add_exception_handler(RequestValidationError, handle_validation_error)
    app.include_router(router)
    access = AccessService(storage)
    app.state.container = SimpleNamespace(storage=storage, users=MockUserProvider(storage), access=access)
    app.state.container.policies = PolicyLoader(POLICY_DIR, storage)
    access.seed_demo_accounts(load_org_data()["account_roles"], password)
    return app


@pytest.fixture
def auth():
    """各用例独立建库、随机初始口令，不写入脚本或批次清单。"""
    password = secrets.token_urlsafe(24)
    storage = SqliteStorage(create_batch() / "flowinvoice.db")
    return build_test_app(storage, password), password


def login(client, password, username="1001"):
    """以真实 JSON 请求登录，后续请求由客户端自动携带 Cookie。"""
    return client.post(LOGIN, json={"username": username, "password": password})


def test_login_and_refresh(auth):
    """核验六人角色、部门与经理关系，以及登录、刷新和密码存储。"""
    app, password = auth
    container = app.state.container
    assert container.users.get_manager("1001")["id"] == "2001"
    assert container.users.get_manager("1002")["id"] == "2003"
    cases = [
        ("1001", "销售部", "employee", "reimburse.submit"),
        ("2001", "销售部", "reviewer", "review.decide"),
        ("4001", "总经办", "leader", "leader.decide"),
        ("3001", "财务部", "cashier", "payment.confirm"),
        ("1002", "研发部", "employee", "reimburse.submit"),
        ("2003", "研发部", "reviewer", "review.decide"),
    ]
    # 业务：S15 的部门负责人只有员工档案和岗位指派，不能因此获授登录权限。
    org = container.storage.load_org()
    assert set(org["employees"]) == {case[0] for case in cases} | {"2002"}
    assert org["employees"]["2002"]["dept"] == "销售部"
    assert org["roles"] == {"直属上级": "2001", "部门负责人": "2002", "财务": "3001", "总经理": "4001"}
    assert container.storage.get_account("2002") is None
    hashes = set()
    with TestClient(app) as client:
        assert login(client, password, "2002").status_code == 401
        assert client.get(ME).status_code == 401
        assert client.post(LOGOUT).status_code == 401
        for employee, dept, role, action in cases:
            response = login(client, password, employee)
            assert response.status_code == 200
            info = response.json()
            assert set(info) == {"employee_id", "name", "dept", "roles", "permissions", "expires_at", "csrf_token"}
            assert info["employee_id"] == employee and info["name"] == container.users.get_employee(employee)["name"]
            assert info["dept"] == dept and info["roles"] == [role] and action in info["permissions"]
            assert ("payment.confirm" in info["permissions"]) == (role == "cashier")
            assert ("originals.read" in info["permissions"]) == (role != "cashier")
            assert response.headers["cache-control"] == "no-store"
            cookie = response.headers["set-cookie"].lower()
            assert all(attr in cookie for attr in ("httponly", "samesite=lax", "path=/api", f"max-age={SESSION_SECONDS}"))
            assert "secure" not in cookie
            assert client.cookies[SESSION_COOKIE] not in response.text and password not in response.text
            refreshed = client.get(ME)
            assert refreshed.json() == info and refreshed.headers["cache-control"] == "no-store"
            stored = container.storage.get_account(employee)["password_hash"]
            assert stored.startswith("$argon2id$") and password not in stored
            hashes.add(stored)
    assert len(hashes) == len(cases)
    with TestClient(app, base_url="https://testserver") as client:
        assert "secure" in login(client, password).headers["set-cookie"].lower()
        assert client.get(ME).status_code == 200


def test_login_rejections(auth):
    """错误账号与错误口令统一拒绝，参数错误不得回显密码。"""
    app, password = auth
    with TestClient(app) as client:
        wrong = login(client, secrets.token_urlsafe(16))
        unknown = login(client, password, "unknown")
        assert wrong.status_code == unknown.status_code == 401 and wrong.json() == unknown.json()
        invalid = client.post(LOGIN, json={"password": password})
        assert invalid.status_code == 422 and password not in invalid.text
        cross = client.post(LOGIN, headers={"Sec-Fetch-Site": "cross-site"},
                            json={"username": "1001", "password": password})
        assert cross.status_code == 403 and SESSION_COOKIE not in client.cookies
        assert client.get(ME).status_code == 401


def test_csrf_and_logout(auth):
    """拒绝缺失、错误和其他会话的令牌；注销后重放旧 Cookie 必须失败。"""
    app, password = auth
    with TestClient(app) as client, TestClient(app) as other:
        csrf = login(client, password).json()["csrf_token"]
        old = client.cookies[SESSION_COOKIE]
        other_csrf = login(other, password).json()["csrf_token"]
        assert old != other.cookies[SESSION_COOKIE] and csrf != other_csrf
        for headers in ({}, {"X-CSRF-Token": "invalid"}, {"X-CSRF-Token": other_csrf}):
            assert client.post(LOGOUT, headers=headers).status_code == 403
            assert client.get(ME).status_code == 200
        response = client.post(LOGOUT, headers={"X-CSRF-Token": csrf})
        assert response.status_code == 204 and not response.content and SESSION_COOKIE not in client.cookies
        client.cookies.set(SESSION_COOKIE, old, path="/api")
        assert client.get(ME).status_code == 401
        assert client.post(LOGOUT, headers={"X-CSRF-Token": csrf}).status_code == 401
        assert other.get(ME).status_code == 200


def test_expiry(auth):
    """浏览器仍携带 Cookie 时，服务端在到期秒拒绝读写，库内只保留摘要。"""
    app, password = auth
    with TestClient(app) as client:
        info = login(client, password).json()
        token = client.cookies[SESSION_COOKIE]
        with app.state.container.storage._identity_db() as execute:
            row = execute("SELECT * FROM auth_sessions").fetchone()
            assert row["token_digest"] == hashlib.sha256(token.encode()).hexdigest()
            assert token not in str(dict(row)) and info["csrf_token"] not in str(dict(row))
            assert row["expires_at"] == info["expires_at"]
        with patch("app.shared.access.time", return_value=info["expires_at"] - 1):
            assert client.get(ME).status_code == 200
        with patch("app.shared.access.time", return_value=info["expires_at"]):
            assert client.get(ME).status_code == 401
            assert client.post(LOGOUT, headers={"X-CSRF-Token": info["csrf_token"]}).status_code == 401


def test_org_live(auth):
    """已有 OA 和会话都应读取其他连接刚提交的档案与岗位。"""
    app, password = auth
    container = app.state.container
    users = container.users
    token = container.access.login("1001", password)
    employee = dict(users.get_employee("1001"), name="测试调岗", dept="研发部",
                    email="qa@example.invalid", manager="2003", grade="经理")
    writer = SqliteStorage(container.storage._db_path)
    writer.update_employee(employee)
    writer.set_approver("部门负责人", "2003")
    assert users.get_employee("1001") == employee
    assert users.get_manager("1001") == users.get_approver("部门负责人") == users.get_employee("2003")
    identity = container.access.get_identity(token)
    assert (identity["name"], identity["dept"]) == (employee["name"], employee["dept"])
    users.get_employee("1001")["manager"] = None
    assert users.get_manager("1001")["id"] == "2003"
    with pytest.raises(KeyError, match="员工不存在"):
        writer.update_employee(dict(employee, id="missing"))
    with pytest.raises(KeyError, match="员工不存在"):
        writer.set_approver("部门负责人", "missing")
    assert users.get_approver("部门负责人")["id"] == "2003"
    writer.set_approver("部门负责人", None)
    with pytest.raises(KeyError, match="审批角色未配置"):
        users.get_approver("部门负责人")


def test_org_restart(auth):
    """旧库已改档案、撤销的岗位和自定义登录名不能被演示默认值覆盖。"""
    app, password = auth
    storage = app.state.container.storage
    storage.update_employee(dict(storage.get_employee("1001"), name="旧库员工", dept="研发部", manager=None))
    storage.set_approver("部门负责人", None)
    with storage._identity_db() as execute:
        execute("UPDATE auth_accounts SET login_name='legacy' WHERE employee_id='1001'")
    before = storage.load_org()
    for _ in range(2):
        restarted = build_test_app(SqliteStorage(storage._db_path), secrets.token_urlsafe(24)).state.container
        assert restarted.storage.load_org() == before
        assert restarted.access.login("legacy", password)
        assert not restarted.access.login("1001", password)
        with pytest.raises(KeyError, match="未配置直属上级"):
            restarted.users.get_manager("1001")
        with pytest.raises(KeyError, match="审批角色未配置"):
            restarted.users.get_approver("部门负责人")


def test_disable_and_reseed(auth):
    """重跑组织和账号初始化后，保留禁用、授权变化、额外档案和审批角色。"""
    from app.adapters.mock_oa import MockUserProvider
    from app.adapters.org import load_org_data

    app, password = auth
    container = app.state.container
    storage = container.storage
    with TestClient(app) as client, TestClient(app) as other:
        login(client, password)
        login(other, password)
        before = storage.get_account("1001")["password_hash"]
        with storage._identity_db() as execute:
            execute("UPDATE auth_accounts SET enabled=FALSE WHERE employee_id='1001'")
            execute("UPDATE account_roles SET role_code='employee' WHERE employee_id='2001'")
            execute("INSERT INTO account_roles VALUES ('2001','reviewer')")
            execute("DELETE FROM account_roles WHERE employee_id='3001'")
            execute("INSERT INTO employees (id, name) VALUES ('extra','QA')")
        storage.set_approver("部门负责人", "extra")
        assert client.get(ME).status_code == other.get(ME).status_code == 401
        users = MockUserProvider(storage)
        container.access.seed_demo_accounts(load_org_data()["account_roles"], secrets.token_urlsafe(24))
        assert storage.get_account("1001")["password_hash"] == before
        assert users.get_approver("部门负责人")["id"] == "extra"
        assert login(client, password).status_code == 401
        with storage._identity_db() as execute:
            execute("UPDATE auth_accounts SET enabled=TRUE WHERE employee_id='1001'")
        assert client.get(ME).status_code == other.get(ME).status_code == 401
        assert login(client, password).status_code == 200
        info = login(client, password, "2001").json()
        assert set(info["roles"]) == {"employee", "reviewer"}
        assert {"review.decide", "reimburse.submit"} <= set(info["permissions"])
        assert login(client, password, "3001").json()["permissions"] == []


def check_service(directory, password, pipe, first):
    """每次从新解释器运行真实容器与 lifespan，凭据只经进程内存传递。"""
    configure_demo(directory)
    from app.core.config import DB_PATH

    assert DB_PATH == directory / "flowinvoice.db"
    if first:
        # 作用：模拟本机隐藏输入，原样运行带账号和四票的建批逻辑。
        with patch("scripts.seed_demo.read_demo_password", return_value=password):
            seed_batch(directory, date.today(), with_accounts=True)
        assert DB_PATH.is_file() and (directory / "checkpoints.sqlite").is_file()
    from app.main import app

    with TestClient(app) as client:
        storage = app.state.container.storage
        if first:
            info = login(client, password).json()
            # 业务：模拟高序号的遗留失败任务。重启必须保留归属，并跳过没有主单的任务号。
            job = f"REIM{date.today():%Y%m%d}-1001"
            storage.create_submission(job, {"employee_id": "1001"}, status="failed")
            with storage._identity_db() as execute:
                execute("UPDATE auth_accounts SET enabled=FALSE WHERE employee_id='1002'")
                execute("UPDATE account_roles SET role_code='leader' WHERE employee_id='2003'")
            pipe.send((client.cookies[SESSION_COOKIE], info))
        else:
            token, info = pipe.recv()
            client.cookies.set(SESSION_COOKIE, token, path="/api")
            assert client.get(ME).json() == info
            from app.core.ids import new_request_id

            jobs = client.get("/api/submissions").raise_for_status().json()
            assert len(jobs) == 1 and jobs[0]["request_id"].endswith("-1001")
            assert new_request_id().endswith("-1002")
            assert client.post(LOGOUT, headers={"X-CSRF-Token": info["csrf_token"]}).status_code == 204
            assert login(client, password, "1002").status_code == 401
            assert login(client, password, "2003").json()["roles"] == ["leader"]
            assert login(client, password).json()["roles"] == ["employee"]


def test_service_restart():
    """同批启动两次，验证会话、密码、角色和禁用状态均可跨服务进程恢复。"""
    directory = create_batch()
    password = secrets.token_urlsafe(24)
    ctx = multiprocessing.get_context("spawn")
    reader, writer = ctx.Pipe(duplex=False)
    for first, pipe in [(True, writer), (False, reader)]:
        process = ctx.Process(target=check_service, args=(directory, password, pipe, first))
        process.start()
        process.join()
        assert process.exitcode == 0, directory.name


def test_reject_cached_config(monkeypatch):
    """模拟配置提前载入，要求在打开数据库之前拒绝串批。"""
    from app.core import config

    first, second = create_batch(), create_batch()
    monkeypatch.setattr(config, "DATA_DIR", first)
    with patch.dict("os.environ"), pytest.raises(RuntimeError, match="配置与独立批次不匹配"):
        seed_batch(second, date.today())
    with pytest.raises(RuntimeError, match="必须是独立批次"):
        configure_demo(BATCHES.parent)
    assert not list(first.iterdir()) and not list(second.iterdir())
