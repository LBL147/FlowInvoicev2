"""财务助手。授权范围由调用方和登录态共同确定，月报与看板共用付款时间和金额口径。"""
import re
from collections import Counter
from datetime import datetime, timedelta

from app.adapters.base import is_todo_for
from app.core.money import to_money
from app.shared.access import can_read_request, owns_request
from app.shared.analytics import BUSINESS_TZ, _payment_time, dashboard
from app.shared.assistant import Explanation, explain


def question_month(question: str, default: str | None) -> str:
    """显式问句优先，其次使用界面月份。"""
    today = datetime.now(BUSINESS_TZ).date()
    if "上月" in question or "上个月" in question:
        return (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
    if re.search("本月|这个月|当月", question):
        return today.strftime("%Y-%m")
    match = re.search(r"(?<!\d)([1-9]\d{3})[-年/](0?[1-9]|1[0-2])(?:月|(?!\d))", question)
    if match:
        return f"{match[1]}-{int(match[2]):02d}"
    match = re.search(r"(?<!\d)(0?[1-9]|1[0-2])月", question)
    if match:
        return f"{today.year}-{int(match[1]):02d}"
    return default or today.strftime("%Y-%m")


def company_report(states, user, month: str, question: str) -> Explanation:
    """只返回看板已授权汇总。外发摘要中票种限于本地固定枚举。"""
    data = dashboard(states, user, month=month)
    metrics = data["metrics"]
    paid = to_money(metrics["paid"])
    prior = to_money(data["trend"][-2]["amount"])
    delta = paid - prior
    reply = Explanation("公司月度付款与复核分析")
    reply.fact("paid", f"{month} 已付", f"{paid:.2f} 元")
    reply.fact("approved", "当前待付", metrics["approved"] + " 元")
    reply.fact("in_review", "当前在审", metrics["in_review"] + " 元")
    reply.fact("needs_comment", "当前需批注", str(metrics["needs_comment"]) + " 单")
    change = f"较上月变化 {delta:+.2f} 元"
    if prior:
        change += f"（{delta / prior * 100:+.1f}%）"
    else:
        change += "（上月为零，不计算百分比）"
    lines = {
        "paid": f"{month} 公司已模拟付款 {paid:.2f} 元，{change}",
        "pending": f"当前已批准待付 {metrics['approved']} 元，在审 {metrics['in_review']} 元",
        "risk": f"当前有 {metrics['needs_comment']} 单需批注",
    }
    if metrics["needs_comment"]:
        lines["risk"] += "，建议审批人逐单核对制度依据与特批意见"
    if data["categories"] and paid:
        top = max(data["categories"], key=lambda item: to_money(item["amount"]))
        kind = top["invoice_type"]
        if kind not in ("酒店发票", "火车票", "机票", "打车行程单"):
            kind = "其他票种"
        value = to_money(top["amount"])
        lines["category"] = f"已付金额最高的票种为{kind}，共 {value:.2f} 元，占 {value / paid * 100:.1f}%"
    else:
        lines["category"] = "所选月无已付费用可供分类"
    # 业务：优先回答用户关注的指标，月报其余内容仍可对账。
    first = ("risk" if re.search("风险|异常|批注", question) else
             "pending" if re.search("待付|在审|没付", question) else
             "category" if re.search("最多|最高|分类|占比", question) else "paid")
    reply.parts = [lines.pop(first), *lines.values()]
    return reply


def scoped_report(states, user, month: str, question: str, mine: bool) -> Explanation:
    """个人按本人归属统计，审批岗只汇总当前实际待办。"""
    rows = [s for s in states if can_read_request(user, s)
            and (owns_request(user, s) if mine else is_todo_for(s, user.employee_id))]
    reply = Explanation("个人报销与付款情况" if mine else "当前审批待办")
    outstanding = to_money(0)
    for status, label in (("in_review", "在审" if mine else "待我审批"),
                          ("approved", "待付"), ("paid", "已模拟付款")):
        if not mine and status != "in_review":
            continue
        selected = [s for s in rows if s["process_status"] == status]
        if status == "paid":
            selected = [s for s in selected if (stamp := _payment_time(s)) and stamp.strftime("%Y-%m") == month]
        amount = sum((to_money(s.get("total_amount") if s.get("total_amount") is not None
                               else (s.get("invoice_data") or {}).get("amount")) for s in selected), to_money(0))
        title = (month if status == "paid" else "当前") + " " + label
        if status != "paid":
            outstanding += amount
        reply.fact(status, title, f"{amount:.2f} 元")
        reply.parts.append(f"{title} {len(selected)} 单，共 {amount:.2f} 元")
    if mine and re.search("未到账|没到账|未付|没付|未打款", question):
        reply.parts.insert(0, f"当前在审与待付合计 {outstanding:.2f} 元，最终以审批结果为准")
    counts = Counter(i.get("rule_id") for s in rows if s["process_status"] == "in_review"
                     for i in (s.get("risk_report") or {}).get("items", [])
                     if i.get("action") in ("comment_required", "notice"))
    if counts or re.search("异常|风险|超标", question):
        risks = [f"{label} {counts[k]} 项" for k, label in RISK_NAMES.items() if counts[k]]
        reply.parts.append("当前在审风险提示包括" + "、".join(risks) if risks else "当前在审单未记录可分析的风险项")
    return reply


RISK_NAMES = {"T01": "住宿超标", "T02": "席别超标", "BUD01": "预算超额", "R01": "相似报销", "R02": "申报金额差异"}


def risk_analysis(detail, policies, rag) -> Explanation:
    """沿用投影后证据和制度快照。关联票据、人名与单号均不进入模型。"""
    report = detail.get("risk_report") or {}
    reply = Explanation("单据异常原因与补正建议")
    rejected = detail.get("rejected") or []
    if rejected:
        duplicates = sum(t.get("category") == "duplicate_invoice" for t in rejected)
        reply.parts.append(f"拒收 {len(rejected)} 张，其中 {duplicates} 张票号重复，拒收票不计入报销")
        for t in rejected:
            reply.cite("ticket", t.get("ticket_ref"), f"第 {t.get('upload_index')} 张 · 拒收")
    issues = [i for i in report.get("items", []) if i.get("action") in ("comment_required", "notice")]
    for code in dict.fromkeys(i.get("rule_id") for i in issues):
        group = [i for i in issues if i.get("rule_id") == code]
        if code in {"T01", "BUD01", "T02"}:
            evidence = explain(detail, code, None, policies, rag)
            if not evidence.topic:
                reply.topic = ""
            reply.parts.extend(evidence.parts)
            reply.facts.extend(f for f in evidence.facts if f["field"] != "policy_version")
            for c in evidence.citations:
                reply.cite(**c)
        elif code == "R01":
            reply.parts.append("同日同商户存在相似报销，请核对交易明细，不据此认定违规")
        else:
            reply.parts.append(f"另有 {len(group)} 项提示，请对照申报额与票面核实")
    if any(i["action"] == "comment_required" for i in issues):
        reply.parts.append("超标项分别核对，不叠加扣款，特批需填写意见")
    if not reply.parts:
        reply.topic = ""
        reply.parts.append("本单没有可用的异常记录，请查看原始审核结论")
    return reply
