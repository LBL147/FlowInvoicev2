"""将原判定整理为提交时的只读证据。这里不再计算金额或查询票池。"""


def build_risk_report(state: dict, policy: dict) -> dict:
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
