"""S16-13。PYTEST_DONT_REWRITE 不展开测试会话。"""
import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from unittest.mock import patch

import pytest

from app.adapters.auth_storage import UserTransaction
from app.api import service
from app.container import build_container
from app.shared.assistant import explain
from app.tasks.sla_task import sla_sweep_once
from qa.test_organization import role
from qa.test_users import directory, sign_in

URL = "/api/admin/settings"
BASE = "travel-demo-v1"
VALUES = dict(approval_threshold="1550.01", hotel_daily_limit="420.25", approval_sla_hours=2,
              approval_escalate_hours=4, basis="差旅补充规定第十三条")


def save(admin, draft_id=None, **changes):
    """保存并读回服务端的预览。"""
    body = dict(base=BASE, draft_id=draft_id, values={**VALUES, **changes})
    assert admin.put(URL + "/draft", json=body).status_code == 204
    return admin.get(URL).json()["draft"]


def publish_and_restore(admin):
    """以真实管理写入覆盖三类审计。"""
    draft = save(admin)
    assert admin.post(URL + "/publish", json=dict(base=BASE, draft_id=draft["draft_id"])).status_code == 204
    assert admin.post(URL + "/restore", json=dict(base="travel-v2", restore=BASE)).status_code == 204


def test_history_and_permissions(directory):
    app, admin, _, pw = directory
    user = sign_in(app, "1001", pw)
    assert user.get(URL).status_code == 403
    for method, action in [("put", "draft"), ("post", "publish"), ("post", "restore")]:
        assert getattr(user, method)(URL + "/" + action, json={}).status_code == 403
        assert getattr(admin, method)(URL + "/" + action, json={}, headers={"X-CSRF-Token": ""}).status_code == 403
    marker = secrets.token_hex(20)
    # 业务：只有独立装配的客户端表示模型已配置，通用密钥不能开启原图。
    db = app.state.container.storage
    with patch("app.core.config.LLM_API_KEY", marker):
        assert not admin.get(URL).json()["model_configured"]
    call = db.reserve_model_call("tools", 1, mode="assist")
    with patch.object(app.state, "review_client", marker, create=True):
        publish_and_restore(admin)
        response = admin.get(URL)
        assert response.json()["model_configured"] and marker not in response.text
        assert response.json()["model_usage"] == dict(calls=1, limit=100, tokens=None, unknown_calls=1)
        assert call not in response.text and user.get(URL).status_code == 403
        assert not any(s in response.text for s in ("LLM", "password", "api_key", "company_name"))
    current, previous, initial = response.json()["history"]
    assert current["restored_from"] == initial["version"] == BASE and current["version"] == "travel-v3"
    assert current["values"] == initial["values"] and previous["values"] == VALUES
    assert previous["actor"] == current["actor"] == "9001" and previous["effective_at"]
    assert response.json()["draft"] is None


def test_validation_and_conflicts(directory):
    app, admin, _, pw = directory
    before = admin.get(URL).json()
    for changes in (dict(approval_threshold=False), dict(approval_threshold="0.001"), dict(hotel_daily_limit=0),
                    dict(approval_sla_hours=-1), dict(approval_escalate_hours=1.5), dict(basis=" "),
                    dict(approval_escalate_hours=2), dict(approval_sla_hours=0), dict(approval_rules=[])):
        response = admin.put(URL + "/draft", json=dict(base=BASE, draft_id=None, values={**VALUES, **changes}))
        assert response.status_code in (409, 422)
        assert admin.get(URL).json() == before
    first = save(admin)
    assert role(admin, "1002", "admin") == 204
    other = sign_in(app, "1002", pw)
    assert other.get(URL).json()["draft"] is None
    body = dict(base=BASE, draft_id=first["draft_id"])
    assert other.post(URL + "/publish", json=body).status_code == 409
    second = save(admin, first["draft_id"], approval_escalate_hours=0, approval_sla_hours=0)
    assert admin.post(URL + "/publish", json=body).status_code == 409
    body["draft_id"] = second["draft_id"]
    with patch.object(UserTransaction, "audit", side_effect=RuntimeError), pytest.raises(RuntimeError):
        admin.post(URL + "/publish", json=body)
    assert admin.get(URL).json()["draft"] == second
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(lambda _: admin.post(URL + "/publish", json=body).status_code, range(2))) == [204, 409]
    assert len(admin.get(URL).json()["history"]) == 2
    assert admin.post(URL + "/restore", json=dict(base=BASE, restore=BASE)).status_code == 409


def test_submission_versions(directory):
    """入队、发布、执行、回退、跨容器解释和扫描使用同一单据版本。"""
    _, admin, path, _ = directory
    container = build_container(path)
    meta = dict(employee_id="1001", direction="travel", mode="direct", object_key="sample")
    with patch.object(service, "ASYNC_ENABLED", True), patch.object(service, "_deliver_to_worker"):
        service.start_reimbursement(container, meta, "queued")
    draft = save(admin)
    assert [len(x["roles"]) for x in draft["examples"]] == [1, 2, 2]
    assert container.policies.load("travel")["policy_version"] == BASE
    assert admin.post(URL + "/publish", json=dict(base=BASE, draft_id=draft["draft_id"])).status_code == 204

    def submit(rid, amount):
        invoice = dict(invoice_no=rid, invoice_type="酒店发票", date=date.today().isoformat(), amount=amount)
        with patch.object(container.ocr, "extract_bytes", return_value=invoice), patch.object(
                container.object_storage, "get", return_value=b"sample"):
            if rid == "queued":
                return service.run_submit_pipeline(container, container.storage.get_submission(rid)["snapshot"], rid)
            return service.start_reimbursement(container, meta, rid)

    old = submit("queued", 1550.01)
    assert old["policy_version"] == BASE and len(old["approval_chain"]) == 1
    assert old["risk_report"]["items"][0]["limit"] == "300.00"
    for i, example in enumerate(draft["examples"]):
        new = submit(f"new-{i}", float(example["amount"]))
        assert new["policy_version"] == "travel-v2"
        assert [n["role"] for n in new["approval_chain"]] == example["roles"]
        assert new["risk_report"]["items"][0]["limit"] == "420.25"
        assert new["risk_report"]["policy"]["similarity_threshold"] == "1550.01"
    assert admin.post(URL + "/restore", json=dict(base="travel-v2", restore=BASE)).status_code == 204
    container = build_container(path)
    restored = submit("after", 1550.02)
    assert restored["policy_version"] == "travel-v3" and len(restored["approval_chain"]) == 1
    start = datetime.fromisoformat(restored["paused_at"])
    assert sla_sweep_once(container, start + timedelta(hours=3))["reminded"] == 3
    assert sla_sweep_once(container, start + timedelta(hours=5))["escalated"] == 3
    assert sla_sweep_once(container, start + timedelta(hours=25))["reminded"] == 2
    detail = container.storage.get_request("new-2")
    assert detail["policy_version"] == "travel-v2"
    detail["status"] = detail["process_status"]
    reply = explain(detail, "审批进度", None, container.policies, container.policy_rag)
    assert "1550.01" in "".join(reply.parts)
    reply = explain(detail, "住宿", None, container.policies, container.policy_rag)
    assert "420.25" in "".join(reply.parts)
