# app/core/state.py —— 图全局状态（LangGraph 各节点共享）
# 业务：状态只放流程需要的数据；每个节点单向写自己的字段，不改他人字段（docs/AGENTS.md §7）
from typing import Optional, TypedDict


def original_keys(state: dict) -> set[str]:
    """下载授权和备份校验共用原件范围，兼容历史单票与未入发票池的拒收票。"""
    inputs = [state.get("invoice_input")]
    for group in ("tickets", "rejected"):
        inputs.extend(item.get("invoice_input") for item in state.get(group) or [] if isinstance(item, dict))
    return {item["object_key"] for item in inputs if item and item.get("object_key")}


class ReimbursementState(TypedDict, total=False):
    """报销全流程状态"""

    # —— 输入（api 层注入，来自申报人）——
    employee_dept_snapshot: Optional[str]  # 业务：提交时部门，历史单缺省不回填
    request_id: str                 # 作用：报销单号；同时作为 LangGraph thread_id（中断恢复依据）
    invoice_input: dict             # 作用：标准输入 DTO（见 core/uploader）——兼容保留（=invoice_inputs[0]，请求级共享字段源）
    invoice_inputs: list            # #A 批输入：每元素 = 单张票的上传 meta（识别/验真/硬闸门的最小单元）；单票批=[单个]

    # —— 分类结果（路由依据）——
    business_type: str  # 分类结果(费用类型组,路由依据;当前 travel=差旅;非用户选择的"业务方向")              # 作用：业务方向；业务：travel/procurement...

    # —— 各节点产出（按节点写入）——
    # #A 批结果：tickets=被接受并入审的票（每元素含各自 invoice_input/invoice_data/verification/compliance_checks）；
    #     rejected=被拒的票（不进审批，附 category/message/suggestion 展示给报销人）；total_amount=Σ 被接受票面金额
    tickets: list
    rejected: list
    total_amount: float             # Σ 被接受票面金额：审批链分档 / 预算占用 / 通知金额 / 列表金额列
    invoice_data: dict              # OCR 结构化票面（批节点写；被接受首票镜像，兼容单票视图/展示）
    verification: dict              # 验真结果（批节点写；被接受首票镜像）
    advance_application: Optional[dict]  # 命中的事前申请（匹配节点写）
    compliance_checks: list         # 合规检查项（合规节点写）
    policy_version: str            # 业务：提交时实际使用的差旅演示版本，历史单不回填
    risk_report: dict              # 作用：证据快照，仅展示，不驱动审批或付款
    policy_basis: list              # 制度条款依据（RAG 检索，合规节点写）
    approval_chain: list            # 业务：按有效金额和提交时组织生成的实际审批人快照
    summary: str                    # Agent 审核总结（总结节点写）
    # #32 函数调用留痕：agent 节点自主调用只读工具（search_policy/lookup_employee）的轨迹
    #     [{tool, args, result}]——总结怎么来的可追溯；无 agent（离线降级/确定性模板）则不写此键
    research_notes: list

    # —— 业务闭环（退回 / 作废）——
    return_reason: dict             # 退回/作废原因 {category, message, suggestion}
    process_status: str             # 状态机流转：in_review / returned / approved / paid / voided（paid 由出纳打款节点写入，见 service.pay）
    current_step: str               # 当前挂起点 review / leader_decision / done
    decision: dict                  # HITL 决策（resume 传入）{action, comment, actor}
    approval_records: list          # 各级决策执行记录（驾驶舱统计的数据基础）
