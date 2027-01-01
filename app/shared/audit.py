"""只读审计投影。历史自由文本、原始路由、审批意见和单据内容均不进入响应。"""
import re
from datetime import date, datetime, time

from app.shared.analytics import BUSINESS_TZ
from app.shared.users import ROLE_NAMES

ACTIONS = {
    "policy.draft": "保存制度草稿", "policy.publish": "发布制度", "policy.restore": "回退制度",
    "dashboard.export": "导出财务报表",
    "login": "登录", "logout": "退出登录", "admin.init": "初始化管理员",
    "user.create": "新增员工", "user.edit": "修改资料或调岗", "user.open": "已有档案开户",
    "user.enable": "启用账号", "user.disable": "停用账号", "user.reset": "重置密码",
    "password.change": "本人改密", "sessions.revoke": "撤销会话",
    "department.create": "新建部门", "department.rename": "部门改名", "department.disable": "停用部门",
    "role.grant": "授予角色", "role.revoke": "撤销角色", "assignment.change": "变更岗位指派",
    "access": "访问与规则校验", "approve.review": "复核批准", "return": "复核退回",
    "approve.final": "终审批准", "void": "终审作废", "approve": "批准（历史节点未明）", "pay": "模拟付款",
}
RESULTS = {"success": "成功", "failed": "失败", "denied": "拒绝", "limited": "登录受限",
           "not_found": "未找到或不可见", "created": "创建成功", "unchanged": "未变更"}
SOURCES = {"auth": "身份与管理审计", "record": "审批实绩", "payment": "历史付款快照"}

# 业务：只认可服务端固定文案，旧记录中无法确认的内容不靠替换敏感词来猜测。
_SAFE = {
    "保存差旅制度草稿", "发布差旅制度", "回退差旅制度",
    "建立会话", "账号或口令错误", "账号状态已变更", "失败次数超限", "退出当前会话",
    "创建独立管理账号，仅授予 admin", "管理员已存在，保留账号与授权", "初始口令格式无效",
    "组织未初始化或工号、登录名、管理员已存在", "目标账号不存在", "本人修改密码并撤销会话",
    "新增员工并开通普通账号", "已有档案开通普通账号", "编辑员工资料", "启用账号",
    "停用账号并撤销会话", "重置密码并撤销会话", "新建部门", "停用空部门",
    "不能停用最后一个可用管理员", "不能撤权最后一个可用管理员", "工号已存在，请在原档案上操作",
    "部门名称已存在", "部门不存在或已停用", "部门仍有关联员工，请先调岗后再停用",
    "角色无效或授权状态已变化，请刷新列表", "当前密码不正确", "新密码不能与当前密码相同",
    "账号状态已变更，请刷新列表", "该复核人仍有下属，请先调整员工的直属上级",
    "该员工仍有在途审批责任，请在审批办结后再变更", "仍有在审或待付款单据，请在付款办结后再变更财务人员",
    "该员工有在审报销，请在审批办结后再调岗或调整直属上级", "请先移交终审或付款岗位再撤销角色",
    "终审和付款不得重复指派", "直属上级必须是同部门复核人", "不能选择本人或形成循环上下级关系",
    "请先撤销普通员工角色，避免处理本人报销", "请先移交终审或付款岗位，避免处理本人报销",
    "请选择已启用的部门", "请选择已启用且有复核权限的直属上级", "首审不能与终审或付款人重复",
    "请选择已启用且具备对应岗位权限的员工", "请通过修改密码入口验证本人当前密码",
    "管理权限已失效，请重新登录", "审批意见缺失", "账号已开通或登录名已被占用",
} | {op + role for op in ("授予", "撤销") for role in ROLE_NAMES.values()}
_DEPT = r"[\u4e00-\u9fff]{1,20}[0-9]{0,4}"
_ID = r"[A-Za-z0-9_-]{1,64}"


def _summary(row: dict) -> str:
    action, value = row["action"], row["summary"]
    if row["source"] != "auth":
        return {"approve.review": "直属上级批准", "approve.final": "总经理批准", "return": "退回申请",
                "void": "作废报销单", "pay": "确认模拟付款", "approve": "审批通过"}[action]
    if value in _SAFE:
        return value
    if action == "dashboard.export" and re.fullmatch(
        r"(Excel|PDF) (财务汇总|待付款明细|已付款明细) · (全部部门|指定部门) · (全部费用组|指定费用组)", value
    ):
        return value
    if action == "access":
        match = re.fullmatch(r"(GET|POST|PUT|DELETE|PATCH) (401|403|404)", value)
        if match:
            reason = {"401": "未登录或会话已失效", "403": "权限不足或请求校验未通过", "404": "资源不存在或不可见"}
            return reason[match[2]]
        return "未通过业务规则校验"
    if action == "sessions.revoke" and re.fullmatch(r"撤销 [0-9]{1,9} 个有效会话", value):
        return value
    if action == "assignment.change":
        if re.fullmatch(r"(财务|总经理)指派变更，原工号 (未设置|[0-9]{1,16})", value):
            return value
        if value.startswith("财务指派变更"):
            return "变更财务付款人"
        if value.startswith("总经理指派变更"):
            return "变更终审人"
    if action == "department.rename" and re.fullmatch("部门改名为" + _DEPT, value):
        return value
    if action == "user.edit" and re.fullmatch(f"部门 {_DEPT}，直属上级 (未设置|[0-9]{{1,16}})", value):
        return value
    if action == "user.edit" and value.startswith("部门 ") and "，直属上级 " in value:
        return "调整部门或直属上级"
    return "摘要已隐藏"


def _project(row: dict) -> dict:
    """按当时记录的工号展示，不关联当前姓名、部门和权限。"""
    action, target, actor = row["action"], row["target"], row["actor"]
    stamp = row["stamp"]
    source = SOURCES[row["source"]]
    if action == "pay" and row["source"] == "record":
        source = "付款实绩"
    if action == "access" and target == "/api/dashboard/export":
        target = "财务报表"
    elif action == "access" and str(target).startswith("/"):
        target = "系统管理" if target.startswith("/api/admin/") else "接口访问"
    elif action.startswith("department."):
        target = target if re.fullmatch(_DEPT, target) else "部门"
    elif action == "dashboard.export":
        target = target if re.fullmatch(r"[1-9][0-9]{3}-(0[1-9]|1[0-2])", target or "") else None
    elif action.startswith("policy."):
        target = target if re.fullmatch(r"travel-(demo-)?v[1-9][0-9]*", target or "") else None
    elif not isinstance(target, str) or not re.fullmatch(_ID, target):
        target = None
    return {
        "time": datetime.fromtimestamp(stamp, BUSINESS_TZ).strftime("%Y-%m-%d %H:%M:%S")
        if stamp is not None and -62135596800 <= stamp < 253402272000 else None,
        "actor": actor if actor in ("@anonymous", "@local-cli") or isinstance(actor, str) and re.fullmatch(_ID, actor) else None,
        "target": target, "source": source, "summary": _summary(row),
        "action": action if action in ACTIONS else "unknown",
        "result": row["result"] if row["result"] in RESULTS else "unknown",
        "bill": row["bill"] if re.fullmatch(r"REIM[0-9]{8}-[0-9]{3,}", row["bill"] or "") else None,
    }


def list_audit(storage, filters: dict, page: int, size: int) -> dict:
    """结束日含全天。按企业时区次日零点开区间过滤。"""
    for key in ("start", "end"):
        if filters.get(key):
            day = date.fromisoformat(filters[key])
            filters[key] = int(datetime.combine(day, time.min, BUSINESS_TZ).timestamp()) + (86400 if key == "end" else 0)
    total, rows = storage.query_audit(filters, size, (page - 1) * size)
    return {"total": total, "items": [_project(row) for row in rows], "actions": ACTIONS, "results": RESULTS}
