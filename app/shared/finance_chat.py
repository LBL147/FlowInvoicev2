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


SCOPE_PERMISSIONS = {"company": "dashboard.overview", "mine": "requests.own", "todo": "requests.assigned"}
TURN_LIMIT = 12


def resolve_turn(scope: str, question: str, month: str | None, turns: list[dict]) -> dict:
    """仅延续服务端解析过的条件。把相对日期定格在提问时，跨月回看也能复查同一账期。"""
    previous = next((t for t in reversed(turns) if not t.get("notice")), {})
    default = month or previous.get("month")
    turn = {"question": question, "asked_at": datetime.now(BUSINESS_TZ).isoformat(),
            "month": default if scope in ("mine", "company") else None, "metric": ""}
    if re.search(r"删除|密码|密钥|执行|(?:帮|代|替|请|直接|立即|确认|马上|一键).{0,12}(?:审批|批准|批一下|付款|转账|打款|驳回|退回)(?!多少|金额|情况)|"
                 r"^(?:批准|同意|审批通过|付款|打款|转账)(?:吧|这|该|给|[！!。]|$)", question):
        return {**turn, "notice": "助手只读，无法代为审批、付款或修改数据"}
    if scope != "company" and re.search("公司|所有员工", question):
        return {**turn, "notice": "当前范围不包含公司汇总"}
    follow = bool(re.fullmatch(r"(那|那么|再看|请问)?(上个?月|本月|这个月|当月|(?:\d{4}[-年/])?\d{1,2}月?|"
                               r"多少|多少钱|怎么算|为什么|依据|具体呢|详细说说)?(的)?(呢|吗)?[?？。！!]*", question))
    if scope == "request":
        # 业务：省略主语的追问只允许沿用同一张单的核对项。
        for pattern, metric in (("异常|风险|补正|需要核对|超标原因", "风险"),
                                ("酒店|住宿|T01", "住宿"), ("席别|座位|T02", "席别"),
                                ("预算|BUD01", "预算"), ("相似报销|R01", "相似报销"),
                                ("审批|进度|终审|打款|付款|到账|轮到|处理人", "进度"),
                                ("金额|拒收|合计|重复|入审|多少钱|报了|报销额", "入审金额")):
            if re.search(pattern, question):
                return {**turn, "metric": metric}
        return {**turn, "metric": previous.get("metric", "") if follow else ""}
    if re.search("部门|排行|季度|去年|上周|本周|今年|年度|全年|退回|作废|明细|原件", question):
        return {**turn, "notice": "当前支持月度付款、在审与待付汇总。请在业务页面查看其他维度"}
    if scope != "todo":
        turn["month"] = question_month(question, default)
    metric = next((key for pattern, key in (
        ("风险|异常|超标|批注", "risk"), ("最多|最高|分类|占比", "category"),
        ("未到账|没到账|未付|没付|未打款", "outstanding"), ("待付", "approved"),
        ("在审|待办|审批", "in_review"), ("已付|付款|打款|到账|支出|环比", "paid"),
        ("报告|月报|财务|费用|报销", "summary"),
    ) if re.search(pattern, question)), None)
    compare = bool(re.search("差多少|相差|差额|差了|差距|对比|比较|环比", question))
    if not metric and (follow or compare):
        metric = previous.get("metric")
    if not metric:
        return {**turn, "notice": "请询问报销金额、待办、月报或风险。要查某一笔，请先选择单据"}
    if scope == "todo" and (compare or metric not in ("in_review", "risk", "summary")):
        return {**turn, "notice": "我的待办仅统计当前待我审批的单据和风险"}
    if compare:
        if metric not in ("paid", "summary"):
            return {**turn, "notice": "仅已付金额支持跨月比较，在审、待付和风险按当前状态查询"}
        # 业务：默认比较最近问过的两个不同付款月，固定为较晚月减较早月。
        current = turn["month"]
        other = next((t["month"] for t in reversed(turns) if t["metric"] in ("paid", "summary")
                      and t["month"] != current), None)
        if not other or "环比" in question:
            other = (datetime.strptime(current, "%Y-%m") - timedelta(days=1)).strftime("%Y-%m")
        turn["compare"] = sorted([current, other])
        metric = "paid"
    return {**turn, "metric": metric}


def answer_turn(chat, turn, user, states, detail, policies, rag) -> Explanation:
    """历史与本次回答共用规则。比较两月时复用同一次读取的实时台账，金额全程使用 Decimal。"""
    if turn.get("notice"):
        reply = Explanation("")
        reply.add(turn["notice"], "范围外")
        return reply
    metric = turn["metric"]
    scope = chat["scope"]
    if scope == "request":
        if metric == "风险":
            return risk_analysis(detail, policies, rag)
        return explain(detail, metric + turn["question"], None, policies, rag)

    if metric != "paid":
        if scope == "company":
            return company_report(states, user, turn["month"], metric)
        return scoped_report(states, user, turn["month"], metric, scope == "mine")

    # 业务：公司沿用看板汇总权，个人只算本人可见主单。直接取十进制数，不反解回答文本。
    months = turn.get("compare", [turn["month"]])
    if scope == "company":
        amounts = [to_money(dashboard(states, user, month=m)["metrics"]["paid"]) for m in months]
    else:
        rows = [s for s in states if owns_request(user, s) and can_read_request(user, s)]
        amounts = [scoped_total(rows, "paid", m)[1] for m in months]
    reply = Explanation("公司月度已付金额" if scope == "company" else "个人月度已付金额")
    if len(months) == 1:
        reply.fact("paid", months[0] + " 已付", f"{amounts[0]:.2f} 元")
        reply.add(f"{months[0]} 已模拟付款 {amounts[0]:.2f} 元", "月度已付", paid=f"{amounts[0]:.2f}")
        return reply
    earlier, later = months
    delta = amounts[1] - amounts[0]
    reply.fact("earlier_paid", earlier + " 已付", f"{amounts[0]:.2f} 元")
    reply.fact("later_paid", later + " 已付", f"{amounts[1]:.2f} 元")
    reply.fact("difference", "已付差额（后月减前月）", f"{delta:+.2f} 元")
    reply.add(f"{later} 已付 {amounts[1]:.2f} 元，{earlier} 已付 {amounts[0]:.2f} 元，"
              f"后月减前月相差 {delta:+.2f} 元", "月间差额", difference=f"{delta:.2f}")
    return reply


def company_report(states, user, month: str, metric: str) -> Explanation:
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
    first = ("pending" if metric in ("approved", "in_review", "outstanding") else
             metric if metric in ("risk", "category") else "paid")
    amounts = {"paid": {"paid": f"{paid:.2f}", "change": f"{delta:.2f}"},
               "pending": {"approved": metrics["approved"], "in_review": metrics["in_review"]}}
    for key in sorted(lines, key=lambda k: k != first):
        reply.add(lines[key], key, **amounts.get(key, {}))
    return reply


def scoped_total(rows, status, month):
    """在审与待付按当前状态，已付按企业时区的付款月份。"""
    selected = [s for s in rows if s["process_status"] == status]
    if status == "paid":
        selected = [s for s in selected if (stamp := _payment_time(s)) and stamp.strftime("%Y-%m") == month]
    amount = sum((to_money(s.get("total_amount") if s.get("total_amount") is not None
                           else (s.get("invoice_data") or {}).get("amount")) for s in selected), to_money(0))
    return len(selected), amount


def scoped_report(states, user, month: str | None, metric: str, mine: bool) -> Explanation:
    """个人按本人归属统计，审批岗只汇总当前实际待办。"""
    rows = [s for s in states if can_read_request(user, s)
            and (owns_request(user, s) if mine else is_todo_for(s, user.employee_id))]
    reply = Explanation("个人报销与付款情况" if mine else "当前审批待办")
    outstanding = to_money(0)
    for status, label in (("in_review", "在审" if mine else "待我审批"),
                          ("approved", "待付"), ("paid", "已模拟付款")):
        if not mine and status != "in_review":
            continue
        count, amount = scoped_total(rows, status, month)
        title = (month if status == "paid" else "当前") + " " + label
        if status != "paid":
            outstanding += amount
        reply.fact(status, title, f"{amount:.2f} 元")
        reply.add(f"{title} {count} 单，共 {amount:.2f} 元", label, amount=f"{amount:.2f}")
    if mine and metric == "outstanding":
        reply.add(f"当前在审与待付合计 {outstanding:.2f} 元，最终以审批结果为准", "未付合计", total=f"{outstanding:.2f}")
        reply.lines.insert(0, reply.lines.pop())
    elif mine and metric == "approved":
        reply.lines.insert(0, reply.lines.pop(1))
    counts = Counter(i.get("rule_id") for s in rows if s["process_status"] == "in_review"
                     for i in (s.get("risk_report") or {}).get("items", [])
                     if i.get("action") in ("comment_required", "notice"))
    if counts or metric == "risk":
        risks = [f"{label} {counts[k]} 项" for k, label in RISK_NAMES.items() if counts[k]]
        reply.add("当前在审风险提示包括" + "、".join(risks) if risks else "当前在审单未记录可分析的风险项", "在审风险" if risks else "无在审风险")
    return reply


RISK_NAMES = {"T01": "住宿超标", "T02": "席别超标", "BUD01": "预算超额", "R01": "相似报销", "R02": "申报金额差异"}


def risk_analysis(detail, policies, rag) -> Explanation:
    """沿用投影后证据和制度快照。关联票据、人名与单号均不进入模型。"""
    report = detail.get("risk_report") or {}
    reply = Explanation("单据异常原因与补正建议")
    rejected = detail.get("rejected") or []
    if rejected:
        duplicates = sum(t.get("category") == "duplicate_invoice" for t in rejected)
        reply.add(f"拒收 {len(rejected)} 张，其中 {duplicates} 张票号重复，拒收票不计入报销", "拒收统计")
        for t in rejected:
            reply.cite("ticket", t.get("ticket_ref"), f"第 {t.get('upload_index')} 张 · 拒收")
    issues = [i for i in report.get("items", []) if i.get("action") in ("comment_required", "notice")]
    for code in dict.fromkeys(i.get("rule_id") for i in issues):
        group = [i for i in issues if i.get("rule_id") == code]
        if code in {"T01", "BUD01", "T02"}:
            evidence = explain(detail, code, None, policies, rag)
            if not evidence.topic:
                reply.topic = ""
            reply.lines.extend(evidence.lines)
            reply.facts.extend(f for f in evidence.facts if f["field"] != "policy_version")
            for c in evidence.citations:
                reply.cite(**c)
        elif code == "R01":
            reply.add("同日同商户存在相似报销，请核对交易明细，不据此认定违规", "R01")
        else:
            reply.add(f"另有 {len(group)} 项提示，请对照申报额与票面核实", "申报差异")
    if any(i["action"] == "comment_required" for i in issues):
        reply.add("超标项分别核对，不叠加扣款，特批需填写意见", "特批提示")
    if not reply.parts:
        reply.topic = ""
        reply.add("本单没有可用的异常记录，请查看原始审核结论", "无依据")
    return reply
