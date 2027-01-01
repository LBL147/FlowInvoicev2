"""差旅制度管理。对外只投影可核验参数，审批、预览共用一条分档逻辑。"""
import json
import re
from datetime import datetime
from decimal import Decimal
from time import time
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from app.core.money import INF, to_money
from app.shared.analytics import BUSINESS_TZ
from app.shared.users import UserConflict, UserService

Money = Annotated[Decimal, Field(gt=0, max_digits=12, decimal_places=2)]
Hours = Annotated[StrictInt, Field(ge=0, le=8760)]


class Parameters(BaseModel):
    """只允许调整两档分界、每晚上限与每级挂起起算的两个时点。"""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    approval_threshold: Money
    hotel_daily_limit: Money
    approval_sla_hours: Hours
    approval_escalate_hours: Hours
    basis: str = Field(min_length=1, max_length=100)

    @field_validator("approval_threshold", "hotel_daily_limit", mode="before")
    @classmethod
    def check_money(cls, value):
        # 作用：限定普通十进制表示，拒绝布尔值、指数、非有限值和多余小数位。
        if not re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,2})?", str(value)):
            raise ValueError("金额最多两位小数")
        return value

    def apply(self, current: dict) -> dict:
        """保留 YAML 中的角色和其余制度参数，联动 R01 相似报销提示。"""
        if self.approval_escalate_hours and not 0 < self.approval_sla_hours < self.approval_escalate_hours:
            raise UserConflict("升级须晚于催办，关闭催办时请同时关闭升级")
        if self == parameters(current):
            raise UserConflict("草稿与当前版本相同，请修改后保存")
        small, large = current["approval_rules"]
        limit = float(self.approval_threshold)
        return {
            **current, **self.model_dump(exclude={"approval_threshold", "hotel_daily_limit"}),
            "hotel_daily_limit": float(self.hotel_daily_limit), "similarity_threshold": limit,
            "approval_rules": [dict(small, max_amount=limit), dict(large, min_amount=limit)],
        }


def parameters(policy: dict) -> Parameters:
    """管理页与差异记录共用字段白名单，原始配置不出库到页面。"""
    return Parameters(
        approval_threshold=policy["approval_rules"][1]["min_amount"],
        hotel_daily_limit=policy["hotel_daily_limit"],
        approval_sla_hours=policy["approval_sla_hours"],
        approval_escalate_hours=policy["approval_escalate_hours"],
        basis=policy.get("basis", "travel.yaml · " + policy["clause_refs"]["exception"]),
    )


def approval_roles(policy: dict, amount: Decimal) -> list[str]:
    """金额按分比较，下界含本数。未覆盖金额时阻止降级审批。"""
    return next(rule["chain"] for rule in policy["approval_rules"]
                if to_money(rule.get("min_amount", 0)) <= amount < to_money(rule.get("max_amount", INF)))


def _preview(policy: dict) -> dict:
    """展示实际规则匹配结果，含边界两侧各一分。"""
    values = parameters(policy)
    amounts = [values.approval_threshold + Decimal(delta) / 100 for delta in (-1, 0, 1)]
    return {
        "values": values.model_dump(),
        "examples": [{"amount": amount, "roles": approval_roles(policy, amount)} for amount in amounts],
    }


def settings(storage, actor: str) -> dict:
    """按版本倒序返回只读历史，当前管理员只能取本人基于现行版的草稿。"""
    with storage.user_transaction() as tx:
        rows = tx.travel_history()
        draft = tx.travel_draft(actor, rows[0]["version"])
    history = [{
        "version": row["version"], "actor": row["actor"], "restored_from": row["restored_from"],
        "effective_at": datetime.fromtimestamp(row["effective_at"], BUSINESS_TZ).strftime("%Y-%m-%d %H:%M:%S"),
        **_preview(json.loads(row["policy"])),
    } for row in rows]
    return {"history": history, "draft": draft and {
        "draft_id": draft["draft_id"], **_preview(json.loads(draft["policy"])),
    }}


def change_policy(service: UserService, actor: str, base: str, *, draft_id: str | None = None,
                  values: Parameters | None = None, restore: str | None = None):
    """锁内复查管理授权、基线和草稿标识，版本及审计共同提交。"""
    with service.management(actor) as (tx, _):
        head = tx.travel_version()
        if head["version"] != base:
            raise UserConflict("生效版本已变化，请刷新后重新核对")
        current = json.loads(head["policy"])
        now = int(time())
        if restore is not None:
            source = tx.travel_version(restore)
            if not source or restore == base:
                raise UserConflict("请选择历史版本回退")
            policy = json.loads(source["policy"])
            action, summary = "policy.restore", "回退差旅制度"
        else:
            draft = tx.travel_draft(actor, base)
            if (draft and draft["draft_id"]) != draft_id:
                raise UserConflict("草稿已变化，请刷新后重新预览")
            if values is not None:
                tx.save_draft(actor, base, values.apply(current))
                tx.audit(now, actor, "policy.draft", base, "保存差旅制度草稿")
                return
            if not draft:
                raise UserConflict("请先保存并预览草稿")
            # 作用：发布时重新验证持久化参数，禁止由客户端直接提交审批链。
            policy = parameters(json.loads(draft["policy"])).apply(current)
            action, summary = "policy.publish", "发布差旅制度"
        revision = head["revision"] + 1
        version = f"travel-v{revision}"
        tx.append_policy(revision, dict(policy, policy_version=version), now, actor, restore)
        tx.audit(now, actor, action, version, summary)
