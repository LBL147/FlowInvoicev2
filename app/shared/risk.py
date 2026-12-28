"""组织提交时的证据快照。相似报销只增加提示，原合规与预算判定不重算。"""
import re
from collections import defaultdict
from unicodedata import normalize

from app.adapters.base import StorageProvider
from app.core.money import to_money


def _seller(invoice: dict) -> tuple[str, str]:
    """只使用明确销方字段，统一全半角、空白和大小写，保留分公司、地区等区别。"""
    tax, name = (
        "".join(normalize("NFKC", invoice.get(key) or "").upper().split())
        for key in ("seller_tax_no", "seller_name")
    )
    # 业务：缺税号可按全名核对。残缺税号不强行合并到同名企业。
    if tax in {"无", "未知", "未提供", "N/A", "-", "NULL"}:
        tax = ""
    if tax and (len(tax) not in (15, 18, 20) or not re.fullmatch(r"[A-Z0-9]+", tax) or len(set(tax)) == 1):
        return "", ""
    # 业务：不以简称、通用票种、脱敏或未识别的名称推断销售方。
    suffixes = ("公司", "企业", "集团", "中心", "合作社", "事务所", "商行", "店", "宾馆",
                "旅馆", "饭庄", "服务部", "分局", "LTD", "LTD.", "INC", "INC.")
    if (len(name) < 4 or not name.endswith(suffixes) or not re.fullmatch(r"[\w()·&.-]+", name)
            or re.search(r"未知|不详|未识别|未提供|某某|UNKNOWN", name)):
        name = ""
    return tax, name


def _group_sellers(rows: list, current: str) -> dict:
    """同名出现多个税号时跳过缺税号的票，避免通过同名把不同税号串联。"""
    taxes = defaultdict(set)
    for tax, name, *_ in rows:
        if tax and name:
            taxes[name].add(tax)
    groups = defaultdict(dict)
    for tax, name, rid, ref, amount in rows:
        if not tax and len(taxes[name]) > 1:
            continue
        key = tax or next(iter(taxes[name]), name)
        # 作用：本单先入组，排除只有历史单的组合。金额保留原精度至合计完成。
        if rid != current and key not in groups:
            continue
        groups[key].setdefault(rid, []).append((ref, to_money(amount), tax))
    return groups


def _similar_notices(state: dict, policy: dict, storage: StorageProvider) -> list[dict]:
    """先按整单金额筛选，再按同日销方和不同单号累计入审票面。"""
    limit = to_money(policy["similarity_threshold"])
    if not 0 < to_money(state.get("total_amount")) < limit:
        return []
    current = state["request_id"]
    employee = state["invoice_input"]["employee_id"]
    by_day = defaultdict(list)
    for ticket in state["tickets"]:
        invoice = ticket["invoice_data"]
        tax, name = _seller(invoice)
        if (tax or name) and invoice.get("date"):
            by_day[invoice["date"]].append((tax, name, current, ticket["ticket_ref"], invoice["amount"]))

    notices = []
    for day, rows in by_day.items():
        for row in storage.active_invoice_history(employee, day, current):
            if 0 < to_money(row["request_total"]) < limit:
                tax, name = _seller(row)
                if tax or name:
                    rows.append((tax, name, row["request_id"], row["ticket_ref"], row["amount"]))

        for requests in _group_sellers(rows, current).values():
            if len(requests) < 2:
                continue
            matches = []
            total = to_money(0)
            tax_count = 0
            ticket_count = 0
            for rid, entries in requests.items():
                subtotal = sum(amount for _, amount, _ in entries)
                total += subtotal
                tickets = []
                for ref, amount, tax in entries:
                    # 作用：不投影历史票面原文，旧票没有可靠单内引用时留空。
                    if ref and not re.fullmatch(re.escape(rid) + r"#[1-9]\d*", ref):
                        ref = None
                    tickets.append({"ticket_ref": ref, "amount": f"{amount:.2f}"})
                    tax_count += bool(tax)
                    ticket_count += 1
                matches.append({"request_id": rid, "amount": f"{subtotal:.2f}", "tickets": tickets})
            if total >= limit:
                method = "税号" if tax_count == ticket_count else "规范全名"
                if 1 < tax_count < ticket_count:
                    method = "税号及规范全名"
                notices.append({
                    "rule_id": "R01", "scope": "request", "action": "notice",
                    "basis": f"同一员工，开票日 {day}，销售方按{method}匹配，各单有效总额均低于门槛",
                    "invoice_date": day, "matches": matches,
                    "observed": f"{total:.2f}", "limit": f"{limit:.2f}",
                    "clause_ref": policy["clause_refs"]["R01"],
                    "suggestion": "建议核对相似报销，可正常审批，无需为此填写批注。",
                })
    return notices


def build_risk_report(state: dict, policy: dict, storage: StorageProvider) -> dict:
    """区分审批项和金额提示。拒收留在 rejected，不计入待批注数。"""
    items = []
    refs = policy["clause_refs"]
    for check in state.get("compliance_checks") or []:
        # 业务：日期区间等原检查继续保留在合规清单，无规则编号时不虚构条款。
        if not check.get("rule_id"):
            continue
        items.append({
            **check, "scope": "ticket" if check.get("ticket_ref") else "request",
            "action": "passed" if check["passed"] else "comment_required",
            "clause_ref": refs[check["rule_id"]],
        })
    for ticket in state.get("tickets") or []:
        check = ticket.get("amount_check")
        if check:
            items.append({
                **check, "scope": "ticket", "ticket_ref": ticket["ticket_ref"],
                "upload_index": ticket["upload_index"], "clause_ref": refs[check["rule_id"]],
                "action": "passed" if check["passed"] else "notice",
            })

    items.extend(_similar_notices(state, policy, storage))
    # 作用：同类保留原检查顺序，审批优先。引用列表覆盖拒收，按上传顺序定位。
    priority = {"comment_required": 0, "notice": 1, "passed": 2}
    tickets = [*state["tickets"], *state.get("rejected", [])]
    return {
        "review_count": sum(i["action"] == "comment_required" for i in items),
        "notice_count": sum(i["action"] == "notice" for i in items),
        "items": sorted(items, key=lambda item: priority[item["action"]]),
        "evidence_refs": [t["ticket_ref"] for t in sorted(tickets, key=lambda t: t["upload_index"])],
        "policy": policy,
    }
