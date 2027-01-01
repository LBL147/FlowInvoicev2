# app/tools/notify_tool.py —— 通知工具（审核人 / 报销人 / 全链 / 财务）
# 业务：给不同角色的通知内容与时机不同；写库 + 打印（真实实现对接 IM/站内信）
from app.adapters.base import NotifyProvider, UserProvider


def _amount(state: dict) -> float:
    """#A 多票批金额口径：报销单金额 = Σ 被接受票面（total_amount）；旧单/单票回退 invoice_data.amount"""
    total = state.get("total_amount")
    if total is not None:
        return float(total)
    return float((state.get("invoice_data") or {}).get("amount") or 0)


class NotifyTool:
    """通知封装"""

    def __init__(self, provider: NotifyProvider, users: UserProvider):
        # 作用：注入通知实现
        self._provider = provider
        self._users = users

    def notify_reviewer(self, request_id: str, state: dict) -> None:
        """给第一位审批人发审核总结（人工复核的输入）"""
        first = state["approval_chain"][0]
        title = f"报销单 {request_id} 已提交，待复核"
        content = (
            f"待复核人 {first['name']}（{first['id']}）\n"
            f"报销人 {state['invoice_input'].get('employee_id')}，"
            f"金额 ¥{_amount(state):,.2f}。\n"
            f"Agent 审核总结：\n{state['summary']}"
        )
        self._provider.send(request_id, first["role"], title, content,
                            recipient=first["id"], event="review", permission="review.decide")

    def notify_leader(self, request_id: str, leader: dict) -> None:
        """按审批链快照投递，模拟邮件不影响个人待办。"""
        self._provider.send(request_id, leader["role"], f"报销单 {request_id} 复核通过，待终审",
                            f"待终审人 {leader['name']}（{leader['id']}），请进入审批中心处理。",
                            recipient=leader["id"], event="leader", permission="leader.decide")

    def notify_submitter(self, request_id: str, state: dict) -> None:
        """通知报销人退回原因（可重提）"""
        reason = state.get("return_reason", {})
        # 业务：部分拒收时整单仍继续审批，不能提示整单退回。
        partial = reason.get("category") == "partial_rejected"
        outcome = "部分票据拒收" if partial else "已退回"
        title = f"报销单 {request_id} {outcome}"
        content = f"原因：{reason.get('message', '')}\n建议：{reason.get('suggestion', '')}"
        owner = state["invoice_input"]["employee_id"]
        self._provider.send(request_id, f"报销人 {owner}", title, content, recipient=owner,
                            permission="requests.own", event="partial" if partial else "return")

    def notify_all_chain(self, request_id: str, state: dict) -> None:
        """通知全部审批链角色作废原因（最终否决 → 全员知晓）"""
        reason = state.get("return_reason", {}) or {}
        for node in state.get("approval_chain", []):
            title = f"报销单 {request_id} 已作废"
            content = (
                f"收件人 {node['name']}（{node['id']}）\n"
                f"作废原因：{reason.get('message', '最终审核未通过')}\n建议：{reason.get('suggestion', '')}"
            )
            self._provider.send(request_id, node["role"], title, content,
                                recipient=node["id"], event="void", permission="requests.assigned")

    def notify_finance(self, request_id: str, state: dict) -> None:
        """通知财务（出纳）付款：审批≠支付，付款仅财务执行"""
        title = f"报销单 {request_id} 已批准，待付款"
        content = (
            f"金额 ¥{_amount(state):,.2f}，"
            f"支付方式 {state['invoice_input'].get('payment_method')}，"
            f"请按财务流程处理。"
        )
        self._provider.send(request_id, "财务", title, content,
                            recipient=self._users.get_approver("财务")["id"],
                            event="finance", permission="payment.confirm")

    def notify_gm(self, request_id: str, state: dict) -> None:
        """小额报销告知：总经理未参与审批，批准后仅通知知悉（不占审批资源）"""
        # 业务：制度规定小额免总经理审批，但管理层需知情，故批准后发一条告知留痕
        title = f"报销单 {request_id} 已批准（小额告知）"
        content = (
            f"报销人 {state['invoice_input'].get('employee_id')}，"
            f"金额 ¥{_amount(state):,.2f}，"
            f"已由直属上级审批通过，即将由财务出纳打款，总经理知悉即可。"
        )
        self._provider.send(request_id, "总经理", title, content,
                            recipient=self._users.get_approver("总经理")["id"],
                            event="inform", permission="leader.decide")

    def notify_paid(self, request_id: str, state: dict) -> None:
        """通知报销人出纳已记录模拟付款。"""
        title = f"报销单 {request_id} 已确认模拟付款"
        content = (
            f"金额 ¥{_amount(state):,.2f}，"
            "本次仅记录模拟付款。"
        )
        owner = state["invoice_input"]["employee_id"]
        self._provider.send(request_id, f"报销人 {owner}", title, content, recipient=owner,
                            permission="requests.own", event="paid")
