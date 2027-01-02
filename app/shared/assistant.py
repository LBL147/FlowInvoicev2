"""只读单据助手。输入必须是已按当前查看人投影的单据，模型不能选择单号或调用业务动作。"""
import re
from dataclasses import dataclass, field
from datetime import datetime

from app.core.money import to_money
from app.tools.policy_rag_tool import PolicyRagTool


@dataclass
class Explanation:
    """将可外发的结构化字段与仅在本机展示的事实、跳转键分开。"""

    topic: str
    lines: list[tuple[str, dict]] = field(default_factory=list)
    facts: list[dict] = field(default_factory=list)
    citations: list[dict] = field(default_factory=list)
    as_of: str = field(default_factory=lambda: datetime.now().astimezone().isoformat(timespec="seconds"))

    def add(self, text: str, kind: str, **amounts):
        """业务：展示原句只在本地展开。模型按固定类别和必要金额排序，不读原句或引用正文。"""
        fact = {"类别": kind}
        for key, value in amounts.items():
            if re.fullmatch(r"[+-]?[0-9]{1,14}\.[0-9]{2}", str(value)):
                fact[key] = str(value)
        self.lines.append((text, fact))

    @property
    def parts(self):
        """本地表达与模型选择共用同一序号。"""
        return [text for text, _ in self.lines]

    def fact(self, key, label, value):
        """金额从服务端以两位小数字符串交付。"""
        self.facts.append({"field": key, "label": label, "value": str(value)})

    def cite(self, kind, ref, label, excerpt=""):
        """多票命中同一条款只保留一个入口。"""
        if ref and not any(c["ref"] == ref for c in self.citations):
            self.citations.append({"kind": kind, "ref": ref, "label": label, "excerpt": excerpt})

    def result(self):
        """规则回答独立可用，在线只允许替换经校验的表达。"""
        return dict(answer="。".join(self.parts) + "。", mode="rules", facts=self.facts,
                    citations=self.citations, as_of=self.as_of)


def missing():
    """缺少本单证据时保留回查入口，不猜测历史制度。"""
    reply = Explanation("")
    reply.add("未找到本单对应依据，请回看单据并联系财务人工核对", "缺少依据")
    reply.cite("detail", "review", "回看单据")
    return reply


def get_request_facts(detail: dict, formula: bool) -> Explanation:
    """按入审票与拒收票分别汇总，严禁复述查重原消息中的历史归属。"""
    accepted, rejected = detail.get("tickets") or [], detail.get("rejected") or []
    values = [t["invoice_data"].get("amount") for t in accepted]
    if not accepted and not rejected or any(v is None for v in values):
        return missing()
    total = detail.get("total_amount")
    amount = to_money(total) if total is not None else sum(map(to_money, values), to_money(0))
    reply = Explanation("入审金额怎么算")
    reply.fact("accepted_total", "入审合计", f"{amount:.2f}")
    count = len(accepted) + len(rejected)
    if all(t.get("amount") is not None for t in rejected):
        refused = sum((to_money(t["amount"]) for t in rejected), to_money(0))
        reply.fact("rejected_amount", "拒收合计", f"{refused:.2f}")
        reply.fact("uploaded_total", "上传合计", f"{amount + refused:.2f}")
        reply.add(f"上传 {count} 张共 {amount + refused:.2f} 元", "上传合计", total=f"{amount + refused:.2f}")
    if formula:
        for t in accepted:
            reply.cite("ticket", t.get("ticket_ref"), f"第 {t.get('upload_index')} 张 · 入审")
    for t in rejected:
        index = t.get("upload_index")
        reason = "票号重复" if t.get("category") == "duplicate_invoice" else "未通过校验"
        value = f"{to_money(t['amount']):.2f} 元" if t.get("amount") is not None else "金额未知"
        reply.add(f"第 {index} 张 {value} 因{reason}拒收" if index else f"{value} 因{reason}拒收", reason + "拒收")
        reply.cite("ticket", t.get("ticket_ref"), f"第 {index} 张 · 拒收")
    equation = " + ".join(f"{to_money(v):.2f}" for v in values) + " = " if formula and values else ""
    reply.add(f"入审 {len(accepted)} 张合计 {equation}{amount:.2f} 元", "入审合计", total=f"{amount:.2f}")
    if not reply.citations:
        reply.cite("detail", "review", "回看单据")
    return reply


def progress(detail: dict, policy: dict) -> Explanation:
    """付款以实时台账为准，终审理由仅在版本和实际审批链均匹配时解释。"""
    status, step = detail["status"], detail["current_step"]
    chain = detail.get("approval_chain") or []
    if status == "paid" and detail.get("payment"):
        stage = "已记录模拟付款"
    elif status == "approved":
        stage = "已批准，待出纳确认"
    elif status == "returned":
        stage = "已退回，待报销人补正"
    elif status == "voided":
        stage = "已作废，流程终止"
    elif status == "in_review" and step == "leader_decision" and len(chain) == 2:
        stage = "等待总经理终审"
    elif status == "in_review" and step == "review" and chain:
        stage = "等待直属上级复核"
    else:
        return missing()
    reply = Explanation("本单进度及原因")
    reply.add(stage, stage)
    reply.fact("stage", "当前进度", stage)
    reply.cite("detail", "timeline", "审批进度")
    if status == "paid":
        reply.add("模拟付款不代表银行到账", "付款提示")
    if status == "approved":
        reply.add("尚未记录模拟付款", "待付提示")
    if step == "leader_decision" and status == "in_review":
        if any(r.get("decision") == "approve" for r in detail.get("approval_records") or []):
            reply.add("直属上级已批准", "复核结果")
    if len(chain) == 2 and status == "in_review" and policy:
        rule = next((r for r in policy["approval_rules"] if r["chain"] == [n["role"] for n in chain]), None)
        amount = to_money(detail.get("total_amount"))
        if rule and "min_amount" in rule and amount >= to_money(rule["min_amount"]):
            limit = to_money(rule["min_amount"])
            reply.add(f"入审 {amount:.2f} 元达到两级审批门槛 {limit:.2f} 元，需总经理终审", "终审门槛", limit=f"{limit:.2f}")
            reply.fact("approval_limit", "两级审批门槛", f"{limit:.2f}")
    return reply


# 业务：规则必须对应相应费用组，单据级的预算和相似报销不绑定首票。
GROUPS = {"T01": ("住宿", "酒店发票"), "T02": ("席别", "火车票"),
          "BUD01": ("累计预算", None), "R01": ("相似报销", None)}


def find_policy_clause(item: dict, policy: dict, rag: PolicyRagTool):
    """在同版本发布目录中先查规则映射。BM25 候选须与快照和费用主题相符。"""
    rule = item["rule_id"]
    ref = item.get("clause_ref")
    expected = policy.get("clause_refs", {}).get(rule)
    if not policy or not ref or expected and expected != ref:
        return None
    if expected:
        text = rag.published_clause(ref)
        if text:
            return text
    group = GROUPS[rule][0]
    return next((h["text"] for h in rag.search(group + " " + ref)
                 if h["clause_id"] == ref and group in h["text"]), None)


def explain_check(detail: dict, rule: str, policy: dict, rag: PolicyRagTool) -> Explanation:
    """逐项绑定实际费用票面和制度版本，仅展示授权后的 R01 汇总。"""
    report = detail.get("risk_report") or {}
    group, invoice_type = GROUPS[rule]
    tickets = {t.get("ticket_ref"): t for t in detail.get("tickets") or []}
    reply = Explanation(group + "依据")
    for item in report.get("items", []):
        if item["rule_id"] != rule:
            continue
        text = find_policy_clause(item, policy, rag)
        if not text:
            return missing()
        ref = item["clause_ref"]
        observed, limit = item.get("observed"), item.get("limit")
        if invoice_type:
            ticket = tickets.get(item.get("ticket_ref"))
            if not ticket or ticket["invoice_data"]["invoice_type"] != invoice_type:
                return missing()
            label = f"第 {ticket['upload_index']} 张"
            reply.cite("ticket", ticket["ticket_ref"], label + " · " + group)
            if rule == "T01":
                basis = "估算" if item.get("estimated") else ""
                reply.add(f"{label}住宿{basis}每晚 {observed} 元，演示上限 {limit} 元，超额 {item['difference']} 元",
                          "T01", observed=observed, limit=limit, difference=item["difference"])
                reply.fact("difference", label + "超额", item["difference"])
            else:
                seats = policy["rail_seat_classes"]
                if observed not in seats or limit not in seats:
                    return missing()
                result = "符合标准" if item["passed"] else "超出标准"
                reply.add(f"{label}为{observed}，席别上限{limit}，{result}", "T02" + result)
            reply.fact("observed", label + group, observed)
            reply.fact("limit", label + "标准", limit)
        elif rule == "BUD01":
            if item["action"] == "not_applicable":
                reply.add("直接报销不检查申请预算", "预算不适用")
            else:
                reply.add(f"累计 {observed} 元，预算 {limit} 元，超额 {item['difference']} 元",
                          "BUD01", observed=observed, limit=limit, difference=item["difference"])
                reply.fact("difference", "超预算", item["difference"])
        else:
            reply.add("同日同商户存在相似报销提示，仅建议核对", "R01")
            if observed is not None:
                reply.fact("similar_total", "匹配合计", observed)
            # 业务：相似报销仅在本地说明，关联引用不进入模型。
            reply.topic = ""
        reply.cite("clause", ref, ref, text.split("\n", 1)[-1][:145])
    if not reply.parts:
        return missing()
    version = detail["policy_version"]
    reply.fact("policy_version", "制度版本", version)
    reply.add(f"依据 {version} 的{ref}", rule + "依据")
    return reply


def explain(detail: dict, question: str, intent: str | None, policies, rag: PolicyRagTool) -> Explanation:
    """将自由输入归为本地意图。原始问句、人员、单号、票号及路径均不交给模型。"""
    try:
        version = detail.get("policy_version")
        policy = policies.load("travel", version) if version else {}
    except FileNotFoundError:
        # 业务：版本不明时不引用当前制度替旧单作解释。
        policy = {}
    if intent == "explain_amount" or re.search("进入审批|只报|入审合计", question):
        return get_request_facts(detail, bool(re.search("怎么算|算式|明细|构成", question)))
    if intent == "progress" or re.search("进度|轮到|到账|付款|打款|审批|终审|处理人", question):
        return progress(detail, policy)
    for rule, pattern in (("T01", "酒店|住宿|T01"), ("T02", "席别|座位|T02"),
                          ("BUD01", "预算|BUD01"), ("R01", "相似报销|R01")):
        if re.search(pattern, question) or (rule == "T01" and intent == "hotel"):
            return explain_check(detail, rule, policy, rag)
    if re.search("金额|拒收|合计|重复|入审|多少钱|报了|报销额", question):
        return get_request_facts(detail, bool(re.search("怎么算|算式|明细|构成", question)))
    if re.search("条款|依据|制度|补贴|标准", question):
        return missing()
    reply = Explanation("")
    reply.add("仅支持本单入审金额、进度、住宿、席别、预算及相似报销问题", "范围外")
    return reply
