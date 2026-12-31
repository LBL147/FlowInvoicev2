# app/adapters/org.py —— 组织架构数据装载（#27 去硬编码）
# 业务：org_data.yaml 只提供空库初始档案及岗位，后续变更以数据库为准。
from pathlib import Path

import yaml

from app.core.logging import get_logger, log_info

logger = get_logger("org")

ORG_DATA_FILE = Path(__file__).with_name("org_data.yaml")


def load_org_data() -> dict:
    """分开读取员工、审批链映射和演示账号的初始授权。"""
    with open(ORG_DATA_FILE, encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    employees = {str(e["id"]): e for e in raw.get("employees", [])}
    roles = {str(role): str(emp_id) for role, emp_id in (raw.get("approver_roles") or {}).items()}
    return {"employees": employees, "roles": roles, "account_roles": raw.get("account_roles", {})}


def seed_org(storage) -> None:
    """容器启动时检查并初始化空目录，不同步已有组织。"""
    storage.seed_org(load_org_data())
    log_info(logger, "组织目录初始化检查完成")
