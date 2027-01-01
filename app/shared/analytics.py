"""财务看板。主单决定金额与状态，入审票只用于已付分类，审批记录不参与金额计算。"""
from collections import defaultdict
from collections.abc import Iterable
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Literal

from app.core.money import to_money
from app.shared.access import Principal, can_read_request, has_valid_advance_link

# 业务：付款写入与统计统一使用北京时间，避免依赖宿主机时区。
BUSINESS_TZ = timezone(timedelta(hours=8))
Metric = Literal["in_review", "approved", "paid", "needs_comment"]
UNKNOWN = "未知（旧单）"


def drilldown_metrics(user: Principal) -> list[Metric]:
    """汇总权独立于原单权限，出纳也只能核对待付与已付。"""
    if {"dashboard.details", "requests.finance"}.issubset(user.permissions):
        return ["approved", "paid"]
    return []


def _payment_time(state: dict) -> datetime | None:
    """旧版无偏移的付款时间按企业本地时间解释，缺失或无效不推测月份。"""
    value = (state.get("payment") or {}).get("time")
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(BUSINESS_TZ) if stamp.tzinfo else stamp.replace(tzinfo=BUSINESS_TZ)
    except (ValueError, OverflowError):
        return None


def _categories(state: dict, amount: Decimal) -> dict[str, Decimal]:
    """只拆入审票。老单只存单票时用票面，明细不齐的单独归类，保留主单金额。"""
    tickets = state.get("tickets")
    invoices = [t.get("invoice_data") or {} for t in tickets] if tickets else [state.get("invoice_data") or {}]
    parts = defaultdict(Decimal)
    for invoice in invoices:
        parts[invoice.get("invoice_type") or UNKNOWN] += to_money(invoice.get("amount"))
    if sum(parts.values()) != amount:
        return {UNKNOWN: amount}
    return parts


def dashboard(states: Iterable[dict], user: Principal, *, month: str | None = None, dept: str | None = None,
              expense_group: str | None = None, metric: Metric | None = None,
              page: int = 1, page_size: int | None = 20) -> dict:
    """在同一授权范围、筛选和指标判定下，返回汇总或财务明细页。"""
    now = datetime.now(BUSINESS_TZ)
    month = month or now.strftime("%Y-%m")
    # 作用：按自然月向前移动，跨年和长短月不依赖固定天数。
    start = datetime.strptime(month, "%Y-%m").replace(tzinfo=BUSINESS_TZ)
    months = []
    for _ in range(6):
        months.append(start.strftime("%Y-%m"))
        start = (start - timedelta(days=1)).replace(day=1)
    trend = dict.fromkeys(reversed(months), Decimal(0))
    categories = defaultdict(Decimal)
    totals = dict.fromkeys(("in_review", "approved", "paid"), Decimal(0))
    needs_comment = 0
    items = []
    total = 0
    offset = (page - 1) * (page_size or 0)
    allowed = drilldown_metrics(user)
    if "dashboard.overview" not in user.permissions or (metric is not None and metric not in allowed):
        raise PermissionError("当前账号无权查询该指标明细")

    for state in states:
        # 业务：先排除错挂申请，再按提交快照过滤。部门调动后不追改历史数据。
        status = state.get("process_status")
        if status not in totals or not has_valid_advance_link(state):
            continue
        if metric and (status != metric or not can_read_request(user, state)):
            continue
        department = state.get("employee_dept_snapshot") or UNKNOWN
        group = state.get("business_type") or (state.get("invoice_input") or {}).get("direction") or UNKNOWN
        if (dept and department != dept) or (expense_group and group != expense_group):
            continue

        raw = state.get("total_amount")
        amount = to_money(raw if raw is not None else (state.get("invoice_data") or {}).get("amount"))
        paid_at = None
        if status == "paid":
            paid_at = _payment_time(state)
            if not paid_at:
                continue
            # 业务：先转企业时区再取年月，等价于 [本月 1 日零点，下月 1 日零点)。
            key = paid_at.strftime("%Y-%m")
            if key in trend:
                trend[key] += amount
            if key != month:
                continue
            if not metric:
                for category, value in _categories(state, amount).items():
                    categories[category] += value
        elif status == "in_review":
            # 业务：一单只记一次。旧报告缺计数时沿用批准环节的软检查规则。
            count = (state.get("risk_report") or {}).get("review_count")
            if count is None:
                count = any(c.get("passed") is False for c in state.get("compliance_checks") or [])
            needs_comment += int(bool(count))

        totals[status] += amount
        if metric:
            # 业务：仅服务端导出可取消分页，行和合计来自同一次遍历，避免翻页期间发生付款。
            if page_size is None or offset <= total < offset + page_size:
                items.append({
                    "request_id": state["request_id"], "status": status, "amount": f"{amount:.2f}",
                    "dept": department, "expense_group": group,
                    "payment_time": paid_at.isoformat() if paid_at else None,
                })
            total += 1

    result = {
        "as_of": now.isoformat(timespec="seconds"), "scope": "全公司", "month": month,
        "dept": dept, "expense_group": expense_group,
    }
    if metric:
        return {
            **result, "metric": metric, "page": page, "page_size": page_size,
            "total": total, "total_amount": f"{totals[metric]:.2f}", "items": items,
        }
    return {
        **result, "drilldown_metrics": allowed,
        "metrics": {**{k: f"{v:.2f}" for k, v in totals.items()}, "needs_comment": needs_comment},
        "trend": [{"month": k, "amount": f"{v:.2f}"} for k, v in trend.items()],
        "categories": [{"invoice_type": k, "amount": f"{v:.2f}"} for k, v in sorted(categories.items())],
    }
