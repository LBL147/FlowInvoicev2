"""S16-05 组织管理与身份事务。PYTEST_DONT_REWRITE 防止失败时回显会话。"""
import secrets
import shutil
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import patch

import pytest

from app.adapters.storage import SqliteStorage
from app.shared.access import ADMIN_ID, ROLE_PERMISSIONS
from app.shared.users import UserConflict, approval_route
from qa.test_auth import ME, build_test_app
from qa.test_users import PROFILE, USERS, directory, sign_in

ORG = "/api/admin/organization"
DEPT = "/api/admin/departments"
DISABLE = DEPT + "/disable"
ASSIGN = "/api/admin/assignments"


def role(client, employee, code, grant=True):
    """只修改单个内置授权。"""
    return client.put(f"{USERS}/{employee}/roles", json=dict(role=code, grant=grant)).status_code


def assign(client, position, employee):
    """调整公司级实际指派。"""
    return client.put(ASSIGN, json=dict(role=position, employee_id=employee)).status_code


def test_departments(directory):
    """空部门可选，旧档案同步改名，未开户、停用员工都算关联。"""
    app, admin, path, _ = directory
    storage = app.state.container.storage
    assert admin.put(DEPT, json=dict(name="  ")).status_code == 422
    assert admin.put(DEPT, json=dict(name=" QA ")).status_code == 204
    assert admin.put(DEPT, json=dict(name="qa")).status_code == 409
    assert admin.put(DEPT, json=dict(current="QA", name="销售部")).status_code == 409
    assert admin.put(DEPT, json=dict(current="销售部", name="营销部")).status_code == 204
    assert all(storage.get_employee(k)["dept"] == "营销部" for k in ("1001", "2001", "2002"))
    assert admin.post(DISABLE, json=dict(name="营销部")).status_code == 409
    assert admin.post(DISABLE, json=dict(name="QA")).status_code == 204
    assert admin.put(DEPT, json=dict(current="QA", name="B")).status_code == 409
    assert admin.put(USERS + "/1001", json=dict(PROFILE, dept="QA")).status_code == 409
    for _ in range(2):
        restarted = build_test_app(SqliteStorage(path), secrets.token_urlsafe(24))
        with restarted.state.container.storage.user_transaction() as tx:
            assert tx.departments()["营销部"] and "销售部" not in tx.departments()
            assert not tx.departments()["QA"]
    assert "QA" not in admin.get(USERS).json()["departments"]


def test_permissions_and_boundary(directory):
    """矩阵取真实权限，六位旧用户不可管理；同一 Cookie 不重新登录完成增、撤权。"""
    app, admin, _, demo = directory
    matrix = admin.get(ORG).json()
    assert {r["code"]: set(r["permissions"]) for r in matrix["matrix"]} == ROLE_PERMISSIONS
    assert set(matrix["permissions"]) == set.union(*ROLE_PERMISSIONS.values())
    for actor in ("1001", "1002", "2001", "2003", "3001", "4001"):
        user = sign_in(app, actor, demo)
        assert user.get(ORG).status_code == 403
        assert user.put(DEPT, json=dict(name="测试")).status_code == 403
        assert user.post(DISABLE, json=dict(name="销售部")).status_code == 403
        assert assign(user, "总经理", actor) == role(user, actor, "admin") == 403
    assert role(admin, "1001", "unknown") == role(admin, "2002", "admin") == 409
    other = sign_in(app, "1001", demo)
    assert role(admin, "1001", "admin") == 204
    assert other.get(ORG).status_code == 200
    assert set(other.get(ME).json()["permissions"]) == ROLE_PERMISSIONS["employee"] | {"system.manage"}
    assert role(admin, "1001", "admin", False) == 204
    assert other.get(ORG).status_code == 403
    assert set(other.get(ME).json()["permissions"]) == ROLE_PERMISSIONS["employee"]
    admin.headers.pop("X-CSRF-Token")
    assert role(admin, "1001", "admin") == assign(admin, "财务", "3001") == 403
    assert admin.put(DEPT, json=dict(name="测试")).status_code == 403


def test_invalid_routes(directory):
    """自批、循环、跨部门、同人多节点、无账号或失效授权均被拒绝。"""
    app, admin, _, _ = directory
    storage = app.state.container.storage
    assert role(admin, "1001", "reviewer") == 204
    for key, manager in (("1001", "1001"), ("2001", "1001"), ("1001", "2003"), ("1001", "missing")):
        assert admin.put(USERS + "/" + key, json=dict(PROFILE, dept="销售部", manager=manager)).status_code == 409
    for key in ("missing", "2002", "1001", "4001", "3001"):
        assert assign(admin, "总经理", key) == 409
    assert role(admin, "3001", "leader") == 204
    assert assign(admin, "总经理", "3001") == 409
    assert role(admin, "2001", "reviewer", False) == 409
    assert admin.put(USERS + "/2001/status", json={"enabled": False}).status_code == 409
    assert role(admin, "1002", "leader") == 204
    assert assign(admin, "总经理", "1002") == 409
    assert admin.put(USERS + "/1002/status", json={"enabled": False}).status_code == 204
    assert assign(admin, "总经理", "1002") == 409
    # 业务：即使绕过管理服务写入旧式无效配置，构链仍不能产生无人处理的新单。
    for position, target in (("总经理", "1002"), ("总经理", "2001"), ("财务", "1001"), ("财务", "2002")):
        previous = storage.get_approver_id(position)
        storage.set_approver(position, target)
        with pytest.raises(UserConflict):
            approval_route(storage, "1001", ["直属上级", "总经理"])
        storage.set_approver(position, previous)


@pytest.mark.parametrize("disable", [False, True])
def test_concurrent_last_admin(directory, disable):
    """两个管理员同时移除自己的管理资格，仅有一个成功。"""
    app, admin, _, demo = directory
    assert role(admin, ADMIN_ID, "admin", False) == 409
    assert role(admin, "1001", "admin") == 204
    other = sign_in(app, "1001", demo)
    with ThreadPoolExecutor(2) as pool:
        a = pool.submit(role, admin, ADMIN_ID, "admin", False)
        b = (pool.submit(lambda: other.put(USERS + "/1001/status", json=dict(enabled=False)).status_code)
             if disable else pool.submit(role, other, "1001", "admin", False))
        assert sorted([a.result(), b.result()]) == [204, 409]
    with app.state.container.storage.user_transaction() as tx:
        assert sum(bool(u["enabled"]) and "admin" in u["roles"] for u in tx.directory().values()) == 1


def test_inflight_and_atomic_changes(directory):
    """首审、终审、付款直至办结。失败不留半次变更，每个成功动作仅有一条记录。"""
    app, admin, _, demo = directory
    storage = app.state.container.storage
    assert role(admin, "1002", "employee", False) == 204
    for code in ("leader", "cashier"):
        assert role(admin, "1002", code) == 204
    state = dict(approval_chain=[{"id": "2001"}, {"id": "4001"}], invoice_input={"employee_id": "1001"})
    for status, step in [("in_review", "review"), ("in_review", "leader_decision"), ("approved", "done")]:
        state.update(process_status=status, current_step=step)
        storage.upsert_request("CASE", state, status, step)
        if status == "in_review":
            assert assign(admin, "总经理", "1002") == 409
            assert role(admin, "4001", "leader", False) == 409
            assert admin.put(USERS + "/1001", json=PROFILE).status_code == 409
            if step == "review":
                assert role(admin, "2001", "reviewer", False) == 409
        assert assign(admin, "财务", "1002") == 409
        assert role(admin, "3001", "cashier", False) == 409
    state["process_status"] = "paid"
    storage.upsert_request("CASE", state, "paid", "done")

    def snapshot():
        with storage.user_transaction() as tx:
            return tx.departments(), tx.directory(), tx.approver("总经理")

    before = snapshot()
    changes = [
        lambda: admin.put(DEPT, json=dict(current="销售部", name="营销部")).status_code,
        lambda: role(admin, "1001", "reviewer"),
        lambda: assign(admin, "总经理", "1002"),
        lambda: admin.put(USERS + "/1001", json=PROFILE).status_code,
    ]
    with patch("app.adapters.auth_storage._audit", side_effect=RuntimeError):
        for change in changes:
            with pytest.raises(RuntimeError):
                change()
            assert snapshot() == before
    assert [change() for change in changes] == [204] * 4
    assert storage.get_request("CASE") == state
    with storage._identity_db() as execute:
        events = [dict(r) for r in execute("SELECT * FROM auth_audit WHERE result='success'")]
    assert [e["action"] for e in events if e["action"].startswith(("role.", "department.", "assignment.", "user."))] == [
        "role.revoke", "role.grant", "role.grant", "department.rename", "role.grant", "assignment.change", "user.edit"]
    for payload in (str(events), admin.get(ORG).text, admin.get(USERS).text):
        assert all(s not in payload for s in (demo, "$argon2", "password_hash", admin.headers["X-CSRF-Token"]))


def test_unrelated_role(directory):
    """多角色人员的在途复核只保护真正需要的权限。"""
    app, admin, _, _ = directory
    assert role(admin, "2001", "leader") == 204
    state = dict(approval_chain=[{"id": "2001"}, {"id": "4001"}], current_step="review")
    app.state.container.storage.upsert_request("CASE", state, "in_review", "review")
    assert role(admin, "2001", "leader", False) == 204
    assert role(admin, "2001", "reviewer", False) == 409


def test_upgrade_copy(directory):
    """从隔离批次导出不含部门表的旧格式，再仅在副本执行两次升级。"""
    app, admin, path, _ = directory
    old = path.with_name("legacy.db")
    with closing(sqlite3.connect(path)) as src, closing(sqlite3.connect(old)) as dst:
        script = "\n".join(line for line in src.iterdump() if not line.startswith(
            ('CREATE TABLE departments ', 'INSERT INTO "departments"')))
        dst.executescript(script)
    copy = shutil.copyfile(old, path.with_name("copy.db"))
    original = old.read_bytes()
    for _ in range(2):
        storage = SqliteStorage(copy)
        with storage.user_transaction() as tx:
            assert set(tx.departments()) == {u["dept"] for u in tx.directory().values()}
        assert storage.load_org() == app.state.container.storage.load_org()
    assert old.read_bytes() == original
