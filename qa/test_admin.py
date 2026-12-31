"""S16-03 独立管理员与登录保护。PYTEST_DONT_REWRITE 避免展开随机凭据。"""
import secrets
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.adapters.storage import SqliteStorage
from app.shared.access import ADMIN_ID, LOGIN_COOLDOWN, LOGIN_FAILURE_LIMIT, AccessService
from qa.test_auth import build_test_app, create_batch, login
from scripts import init_admin


@pytest.fixture
def batch():
    """仅使用全新六账号批次，凭据随机生成。"""
    path = create_batch() / "flowinvoice.db"
    password = secrets.token_urlsafe(24)
    return path, build_test_app(SqliteStorage(path), password), password


def test_init_command(batch, capsys):
    """两次运行独立命令，重启后仅第一次口令有效，不向终端输出凭据。"""
    path, app, _ = batch
    first, second = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    with patch("sys.argv", ["init_admin", "--db", str(path)]), patch.object(
        init_admin, "getpass", side_effect=[first, second],
    ):
        init_admin.main()
        init_admin.main()
    output = capsys.readouterr()
    assert all(value not in output.out + output.err for value in (first, second))
    access = AccessService(SqliteStorage(path))
    assert access.login(ADMIN_ID, second) is None
    assert access.get_identity(access.login(ADMIN_ID, first))["permissions"] == ["system.manage"]
    with app.state.container.storage._identity_db() as execute:
        events = execute("SELECT result FROM auth_audit WHERE action = 'admin.init'").fetchall()
    assert sorted(row["result"] for row in events) == ["created", "unchanged"]


@pytest.mark.parametrize("conflict", ["employee", "login", "admin", "removed"])
def test_init_conflict(batch, conflict):
    """同工号档案、异名工号登录、已有管理员和被撤权账号均不得被初始化覆盖。"""
    _, app, _ = batch
    access = app.state.container.access
    storage = access.storage
    with storage._identity_db() as execute:
        if conflict in ("employee", "removed"):
            execute("INSERT INTO employees (id, name) VALUES (?, '原档案')", (ADMIN_ID,))
        elif conflict == "login":
            execute("UPDATE auth_accounts SET login_name = ? WHERE employee_id = '1001'", (ADMIN_ID,))
        else:
            execute("INSERT INTO account_roles VALUES ('1001', 'admin')")
    if conflict == "removed":
        storage.seed_accounts({ADMIN_ID: (storage.get_account("1001")["password_hash"], [])})
    before = storage.load_org(), storage.get_account(ADMIN_ID)
    assert access.initialize_admin(secrets.token_urlsafe(24)) == "denied"
    assert before == (storage.load_org(), storage.get_account(ADMIN_ID))
    with storage._identity_db() as execute:
        assert not execute("SELECT 1 FROM account_roles WHERE employee_id = ?", (ADMIN_ID,)).fetchone()
        assert execute("SELECT result FROM auth_audit WHERE action = 'admin.init'").fetchone()["result"] == "denied"


def test_audit_rollback(batch):
    """审计不可写时，建档、授权、登录和撤销均不得单独提交。"""
    _, app, password = batch
    access = app.state.container.access
    token = access.login("1001", password)
    with patch("app.adapters.auth_storage._audit", side_effect=RuntimeError("audit unavailable")):
        with pytest.raises(RuntimeError):
            access.initialize_admin(secrets.token_urlsafe(24))
        with pytest.raises(RuntimeError):
            access.login("1002", password)
        with pytest.raises(RuntimeError):
            access.storage.revoke_sessions(ADMIN_ID, "1001", 1)
    assert access.get_identity(token) and not access.storage.get_employee(ADMIN_ID)
    with access.storage._identity_db() as execute:
        assert not execute("SELECT 1 FROM auth_sessions WHERE employee_id = '1002'").fetchone()


def test_limit_and_recovery(batch):
    """并发失败不可越限，冷却跨重启且互不影响，成功登录清零，未知账号也受保护。"""
    path, app, password = batch
    wrong = secrets.token_urlsafe(24)
    with TestClient(app) as client, patch("app.shared.access.time", return_value=1000) as clock:
        assert login(client, wrong).status_code == 401
        assert login(client, password).status_code == 200
        with ThreadPoolExecutor(max_workers=4) as pool:
            codes = list(pool.map(lambda _: login(client, wrong).status_code, range(LOGIN_FAILURE_LIMIT + 3)))
        assert sorted(codes) == [401] * LOGIN_FAILURE_LIMIT + [429] * 3
        app.state.container.access = AccessService(SqliteStorage(path))
        assert login(client, password, "1002").status_code == 200
        clock.return_value += LOGIN_COOLDOWN - 1
        blocked = login(client, password)
        assert blocked.status_code == 429 and blocked.headers["Retry-After"] == "1"
        clock.return_value += 1
        assert login(client, password).status_code == 200
        for _ in range(LOGIN_FAILURE_LIMIT):
            assert login(client, password, wrong).status_code == 401
        assert login(client, password, wrong).status_code == 429
    with app.state.container.storage._identity_db() as execute:
        events = [dict(row) for row in execute("SELECT * FROM auth_audit").fetchall()]
    assert all(secret not in str(events) for secret in (password, wrong))
    assert {event["result"] for event in events} == {"success", "failed", "limited"}
