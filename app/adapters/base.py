# app/adapters/base.py —— 外部系统接口抽象（依赖倒置）
# 业务：上层（tools/图）只依赖接口不依赖具体实现；真实 OA/费控/邮件网关实现即可无缝替换（docs/01 §6）
from abc import ABC, abstractmethod
from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.adapters.auth_storage import UserTransaction


def is_todo_for(state: dict, actor: str) -> bool:
    """待办判定（#70 数据隔离）：单据当前步骤的审批人 == actor，才算该角色的待办"""
    # 业务：review 步 = 审批链链首（直属上级）；leader_decision 步 = 链尾（总经理/最终决策人）；
    #       审批人之外的角色（如报销人本人、出纳）看不到这单的"待办"
    if state.get("process_status") != "in_review":
        return False
    chain = state.get("approval_chain") or []
    step = state.get("current_step")
    if step == "review" and chain and chain[0].get("id") == actor:
        return True
    if step == "leader_decision" and chain and chain[-1].get("id") == actor:
        return True
    return False


class UserProvider(ABC):
    """用户 / 组织架构：员工信息、直属上级、各审批角色"""

    @abstractmethod
    def get_employee(self, employee_id: str) -> dict:
        """按工号取员工信息（姓名/部门/邮箱/上级）"""

    @abstractmethod
    def get_manager(self, employee_id: str) -> dict:
        """取直属上级"""

    @abstractmethod
    def get_approver(self, role: str) -> dict:
        """按审批角色取人员（直属上级/部门负责人/财务/总经理）"""


class VerifyProvider(ABC):
    """发票验真 / 查重"""

    @abstractmethod
    def verify(self, invoice_data: dict) -> dict:
        """返回 {verified, duplicate, note}"""


class NotifyProvider(ABC):
    """站内 / IM 通知（审核人、报销人、审批链、财务）"""

    @abstractmethod
    def send(self, request_id: str, to_role: str, title: str, content: str, *,
             recipient: str, event: str, permission: str, step: str = "") -> bool:
        """按实际收件工号投递，仅首次写入返回真。"""


class EmailProvider(ABC):
    """邮件（审批领导触达）"""

    @abstractmethod
    def send(self, request_id: str, to: str, subject: str, body: str) -> None:
        """发一封邮件"""


class StorageProvider(ABC):
    """请求与单据持久化（请求状态 / 事前申请 / 消息 / 邮件）"""

    @abstractmethod
    def list_chats(self, owner: str) -> list[dict]:
        """读取本人会话目录，业务层还需按实时范围过滤。"""

    @abstractmethod
    def get_chat(self, owner: str, chat_id: str) -> dict | None:
        """读取本账号的查询条件，不跨账号查找。"""

    @abstractmethod
    def save_chat(self, owner: str, chat: dict) -> bool:
        """仅在版本未变时保存，防止迟到响应覆盖或复活已清空的对话。"""

    @abstractmethod
    def clear_chat(self, owner: str, chat_id: str) -> bool:
        """清空本人指定会话。"""

    # ---- 报销请求 ----
    @abstractmethod
    def upsert_request(
        self, request_id: str, state: dict, status: str, current_step: str, *, record: dict | None = None,
    ) -> None:
        """保存请求状态，可在同一事务内追加操作记录，避免付款只落一半。"""

    @abstractmethod
    def get_request(self, request_id: str) -> dict | None:
        """按单号取请求状态（dict）"""

    @abstractmethod
    def dashboard_states(self) -> list[dict]:
        """按主键倒序读取看板候选快照，每单一行，保留入审票和付款时间供共享层核算。"""

    @abstractmethod
    def list_requests(
        self,
        status: str | None = None,
        *,
        employee_id: str | None = None,
        approver_id: str | None = None,
        visible: Callable[[dict], bool] | None = None,
        resolve: Callable[[dict], dict] | None = None,
        actions: Callable[[dict], list[str]] | None = None,
    ) -> list[dict]:
        """按需投影实时状态，应用可见范围后生成摘要。内部任务仍可直接查行。"""

    # ---- 组织架构（#27 去硬编码：员工/审批角色入库） ----
    @abstractmethod
    def seed_org(self, payload: dict) -> None:
        """仅为空目录初始化员工及审批岗位，已有组织以库内数据为准。"""
        # payload 形态：{"employees": {id: {name/dept/email/manager/grade}}, "roles": {role: employee_id}}

    @abstractmethod
    def load_org(self) -> dict:
        """读回组织架构快照（同 seed_org payload 形态）。"""

    @abstractmethod
    def get_employee(self, employee_id: str) -> dict | None:
        """按工号读取当前员工档案。"""

    @abstractmethod
    def update_employee(self, employee: dict) -> None:
        """按固定工号保存完整档案，不改变登录账号与权限。"""

    @abstractmethod
    def get_approver_id(self, role: str) -> str | None:
        """查询审批岗位的当前指派。"""

    @abstractmethod
    def set_approver(self, role: str, employee_id: str | None) -> None:
        """指派审批岗位，传入 None 撤销指派。"""

    # ---- 身份与会话（时间为 UTC Unix 秒，存储层不接收明文口令或 Cookie） ----
    @abstractmethod
    def seed_accounts(self, accounts: dict[str, tuple[str, list[str]]]) -> None:
        """仅为新工号创建账号和初始角色，保留已有账号的所有变更。"""

    @abstractmethod
    def get_account(self, login_name: str) -> dict | None:
        """取登录校验所需的账号、启用状态和密码哈希。"""

    @abstractmethod
    def initialize_admin(self, employee_id: str, password_hash: str, now: int) -> str:
        """仅在无人占用时创建首位管理员，与审计一起提交。"""

    @abstractmethod
    def record_audit(self, now: int, actor: str, action: str, target: str, result: str, summary: str) -> None:
        """只记录服务端确定的操作信息。"""

    @abstractmethod
    def query_audit(self, filters: dict, limit: int, offset: int) -> tuple[int, list[dict]]:
        """同一快照中按时间倒序查询身份日志和业务实绩。"""

    @abstractmethod
    def get_login_failures(self, login_key: str) -> dict | None:
        """读取本登录名最近的失败窗口。"""

    @abstractmethod
    def fail_login(self, login_key: str, target: str, now: int, until: int) -> None:
        """持久化失败次数和审计事件。"""

    @abstractmethod
    def user_transaction(self, *, write: bool = False) -> AbstractContextManager["UserTransaction"]:
        """员工、账号及其审计共用一个事务。"""

    @abstractmethod
    def create_session(self, token_digest: str, employee_id: str, expires_at: int, login_key: str, now: int,
                       password_hash: str) -> bool:
        """保存会话摘要、清零失败计数并审计成功登录。"""

    @abstractmethod
    def get_session(self, token_digest: str, now: int) -> dict | None:
        """读取当前有效会话的员工信息及实时角色。"""

    @abstractmethod
    def revoke_session(self, token_digest: str, now: int) -> None:
        """注销指定会话，保留首次撤销时间。"""

    @abstractmethod
    def revoke_sessions(self, actor: str, employee_id: str, now: int) -> int | None:
        """撤销目标账号所有有效会话，账号不存在时返回 None。"""

    # ---- 事前申请 ----
    @abstractmethod
    def create_advance(self, advance: dict) -> None:
        """新增事前申请单（upsert；#91 预算池模型：状态只 active/expired，核销走 advance_reservations 台账）"""

    @abstractmethod
    def get_advance(self, app_id: str) -> dict | None:
        """按单号取事前申请"""

    @abstractmethod
    def find_active_advances(self, employee_id: str, direction: str, on_date: str) -> list[dict]:
        """列出区间覆盖该日期的全部有效事前申请（按创建先后；自动匹配歧义判定用，#97）"""

    @abstractmethod
    def list_advances(self, status: str | None = None) -> list[dict]:
        """列出事前申请（可按状态过滤）"""

    @abstractmethod
    def reserve_advance(self, app_id: str, amount: float, request_id: str) -> float:
        """预算占用记账（原子幂等，docs/06 预算台账）：请求单号一次占用一条，重复调用不重复累计，返回累计占用额"""

    @abstractmethod
    def sum_advance_reservations(self, app_id: str) -> float:
        """某事前申请的累计占用额（已 approved 报销单的占用合计）"""

    # ---- 通知 / 邮件留痕 ----
    @abstractmethod
    def add_message(self, request_id: str, to_role: str, content: str) -> None:
        """记录一条通知（演示留痕/驾驶舱查看）"""

    @abstractmethod
    def deliver_message(self, request_id: str, to_role: str, title: str, content: str, *,
                        recipient: str, event: str, permission: str, step: str) -> bool:
        """同一事务记录个人消息和原单留痕，催办前复核待审步骤。"""

    @abstractmethod
    def inbox(self, owner: str, permissions: list[str], page: int) -> dict:
        """仅列本人的授权消息，页码为零时只查计数。"""

    @abstractmethod
    def read_message(self, owner: str, permissions: list[str], message_id: str) -> bool:
        """只标记当前收件人的消息。"""

    @abstractmethod
    def list_messages(self, request_id: str) -> list[dict]:
        """列出某请求的通知记录"""

    @abstractmethod
    def add_email(self, request_id: str, to: str, subject: str, body: str) -> None:
        """记录一封邮件"""

    @abstractmethod
    def list_emails(self, request_id: str) -> list[dict]:
        """列出某请求的邮件记录"""

    # ================= 异步任务（submissions，docs/06 §2） =================

    @abstractmethod
    def create_submission(self, request_id: str, snapshot: dict, status: str = "pending") -> None:
        """提交时落任务行：快照 = 原始输入（file_key + 表单），支持重放"""

    @abstractmethod
    def get_submission(self, request_id: str) -> dict | None:
        """按单号取任务状态（前端轮询）"""

    @abstractmethod
    def update_submission(
        self,
        request_id: str,
        *,
        status: str | None = None,
        error: dict | None = None,
        attempts: int | None = None,
    ) -> None:
        """更新任务状态/失败原因/重试计数"""

    @abstractmethod
    def list_submissions(self, status: str | None = None) -> list[dict]:
        """任务列表（可按状态过滤，worker 领单/启动恢复用）"""

    @abstractmethod
    def reset_stuck_submissions(self) -> int:
        """启动恢复：processing → pending（上次进程崩溃），返回重置数"""

    @abstractmethod
    def requeue_submission(self, request_id: str, *, expected_status: str) -> bool:
        """人工重试 / 周期回收复位：failed|processing → pending（清失败原因、重试计数归零），
        仅复位状态仍与读取时一致的任务，返回是否成功。"""

    @abstractmethod
    def claim_submission(self, request_id: str) -> bool:
        """worker 原子领取：pending → processing（DB 级条件更新，防重复投递双跑）

        返回 True=本 worker 领取成功；False=已被领取/已终态（重复投递幂等丢弃）"""

    # ================= 发票池（真查重，docs/06 §3.1） =================

    @abstractmethod
    def add_invoice(self, invoice: dict) -> bool:
        """票号入池（status=active）；True=入池成功，False=同票号 active 冲突（查重拦截）"""

    @abstractmethod
    def release_invoice(self, request_id: str) -> None:
        """请求进入 returned/voided 终态 → 票号释放（active→released，可再次提交）"""

    @abstractmethod
    def find_invoice(self, invoice_no: str) -> dict | None:
        """按票号查占用中的发票（查重命中返回占用行）"""

    @abstractmethod
    def active_invoice_history(self, employee_id: str, day: str, exclude_id: str) -> list[dict]:
        """同员工同日的历史活动票，带整单有效金额和可选票据引用，供跨单核对。"""

    @abstractmethod
    def find_invoice_items(self, invoice_no: str) -> list:
        """按票号查明细行（invoice_items 子表，一对多；为三单匹配/抵扣台账留位，docs/04 §3.1）"""

    # ================= 审批记录（审计拆表，docs/06 §2） =================

    @abstractmethod
    def add_approval_record(self, request_id: str, record: dict) -> None:
        """追加一条审批执行记录（审计/驾驶舱数据源）"""

    @abstractmethod
    def list_approval_records(self, request_id: str) -> list[dict]:
        """列出某请求的审批记录"""


class ObjectStorage(ABC):
    """发票源文件对象存储（MinIO/S3，docs/06 Phase 2）
    key 即定位符：DB 只存 file_key，文件本体不进数据库（存对象存储）"""

    @abstractmethod
    def put(self, key: str, content: bytes) -> str:
        """写入对象（幂等覆盖），返回对象 key"""

    @abstractmethod
    def get(self, key: str) -> bytes:
        """读取对象内容"""

    @abstractmethod
    def exists(self, key: str) -> bool:
        """对象是否存在"""

    @abstractmethod
    def delete(self, key: str) -> None:
        """删除对象（幂等，不存在不报错）"""
