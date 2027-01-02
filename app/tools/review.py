"""审核模型的只读范围。仅投影服务端已选单据的受理快照，无目录、数据库或写操作入口。"""
import json
import re

from app.adapters.llm import ModelRun, strict_json


class ReviewDenied(Exception):
    """工具权限校验失败，参数仅允许本地固定原因码。"""


def review_scope(state: dict) -> tuple[dict, list]:
    """用本单票序替换真实引用。模型只可选择本次列出的规则与票据组合。"""
    request = state["request_id"]
    if not isinstance(request, str) or not request:
        raise ValueError
    tickets = {}
    for ticket in state["tickets"]:
        index = ticket["upload_index"]
        ref = ticket["ticket_ref"]
        if (type(index) is not int or not 1 <= index <= 10 or ref != f"{request}#{index}"
                or ref in tickets):
            raise ValueError
        tickets[ref] = f"T{index}"

    checks = []
    grade = None
    for item in state["risk_report"]["items"]:
        rule = item["rule_id"]
        if rule not in ("T01", "T02", "BUD01"):
            continue
        args = {"rule_id": rule}
        if rule != "BUD01":
            args["ticket"] = tickets[item["ticket_ref"]]
        elif item.get("ticket_ref"):
            raise ValueError
        # 业务：制度正文、解释、检索结果均不可外发，只开放本次实际适用的标准。
        if rule == "T02":
            value = item["grade"]
            if value not in ("普通员工", "经理", "总监", "高管") or (grade and grade != value):
                raise ValueError
            grade = value
            if item["limit"] not in ("二等座", "一等座", "商务座"):
                raise ValueError
            result = {"limit": item["limit"]}
        elif rule == "BUD01" and item["action"] == "not_applicable":
            result = {"applicable": False}
        else:
            if not re.fullmatch(r"[0-9]{1,14}\.[0-9]{2}", item["limit"]):
                raise ValueError
            result = {"limit": item["limit"]}
        if any(args == previous for previous, _ in checks):
            raise ValueError
        checks.append((args, result))

    bindings = {"search_policy": checks}
    properties = {"rule_id": {"type": "string", "enum": sorted({a["rule_id"] for a, _ in checks})}}
    codes = sorted({a["ticket"] for a, _ in checks if "ticket" in a})
    if codes:
        properties["ticket"] = {"type": "string", "enum": codes}
    tools = [{"type": "function", "function": {
        "name": "search_policy", "description": "查本单受理标准。参数必须完整匹配 checks 中的一项。",
        "parameters": {"type": "object", "properties": properties,
                       "required": ["rule_id"], "additionalProperties": False},
    }}]
    if grade:
        # 业务：仅确实做过席别核对时可查报销人的受理职级，不能替换身份或查当前目录。
        bindings["lookup_employee"] = [({}, {"grade": grade})]
        tools.append({"type": "function", "function": {
            "name": "lookup_employee", "description": "查本单受理时适用的职级",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        }})
    return bindings, tools


def tool_messages(calls: list, bindings: dict, seen: dict, run: ModelRun) -> list:
    """按服务端绑定重建整个回合。任何拒绝只返回固定原因，不复述模型的调用或错误。"""
    if not isinstance(calls, list):
        raise ReviewDenied("invalid_call")
    approved, results = [], []
    for call in calls:
        run.check_budget()
        if (not isinstance(call, dict) or set(call) != {"type", "id", "function"}
                or call["type"] != "function" or not isinstance(call["id"], str)
                or not call["id"] or not isinstance(call["function"], dict)):
            raise ReviewDenied("invalid_call")
        fn = call["function"]
        if set(fn) != {"name", "arguments"} or not isinstance(fn["arguments"], str):
            raise ReviewDenied("invalid_call")
        name = fn["name"]
        if not isinstance(name, str) or name not in bindings:
            raise ReviewDenied("tool_denied")
        try:
            args = strict_json(fn["arguments"])
        except (ValueError, RecursionError):
            raise ReviewDenied("invalid_arguments") from None
        # 作用：只匹配完整对象，拒绝附加字段、错票、跨单和自由查询。
        match = next((pair for pair in bindings[name] if pair[0] == args), None)
        if not match:
            raise ReviewDenied("invalid_arguments")
        if call["id"] in seen or (name, args) in seen.values():
            raise ReviewDenied("duplicate_call")
        seen[call["id"]] = (name, args)
        run.tools += 1
        content = json.dumps(match[1], ensure_ascii=False)
        if len(content) > run.MAX_TOOL_CHARS:
            raise ReviewDenied("result_limit")
        # 作用：不回放模型的调用 ID、正文、推理或参数原文。
        local_id = f"call_{run.tools}"
        approved.append({"id": local_id, "type": "function",
                         "function": {"name": name, "arguments": json.dumps(match[0])}})
        results.append({"role": "tool", "tool_call_id": local_id, "content": content})
    return [{"role": "assistant", "content": "", "tool_calls": approved}, *results]
