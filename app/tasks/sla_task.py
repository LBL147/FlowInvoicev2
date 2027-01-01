"""审批超时扫描。同步部署由 API 单进程执行，异步部署只由 Celery beat 调度。"""
from datetime import datetime
from threading import Event

from app.celery_app import celery_app
from app.core.logging import get_logger, log_error, log_info

logger = get_logger("tasks.sla")
_STEP_LABELS = {"review": "复核", "leader_decision": "终审"}


@celery_app.task(name="flowinvoice.sla_sweep", ignore_result=True)
def sla_sweep():
    """异步部署复用 worker 的容器。"""
    from app.tasks.submit_task import get_container

    _run_scan(get_container())


def run_sync_scans(container, stop: Event) -> None:
    """启动时补扫，之后每轮结束再等一分钟。关闭服务时唤醒退出。"""
    while not stop.is_set():
        _run_scan(container)
        stop.wait(60)


def _run_scan(container) -> None:
    """单轮故障不得终止后续定时扫描。"""
    try:
        stats = sla_sweep_once(container)
        if stats["reminded"] or stats["escalated"]:
            log_info(logger, "审批超时扫描", **stats)
    except Exception as exc:
        log_error(logger, "审批超时扫描失败", error=type(exc).__name__)


def sla_sweep_once(container, now: datetime | None = None) -> dict:
    """按每级挂起时间计算时限，只写个人消息，绝不回写单据或移交审批权。"""
    from app.api.service import _live_state, _lock

    stats = {"scanned": 0, "reminded": 0, "escalated": 0}
    for row in container.storage.list_requests(status="in_review"):
        rid = row["request_id"]
        # 作用：与单进程审批共用临界区，逐单核对行与检查点，跳过旧步骤和终态。
        with _lock:
            state = container.storage.get_request(rid)
            if not state or state.get("process_status") != "in_review":
                continue
            step = state.get("current_step")
            if step not in _STEP_LABELS or step != row["current_step"]:
                continue
            direction = state.get("business_type") or (state.get("invoice_input") or {}).get("direction") or "travel"
            try:
                policy = container.policies.load(direction, state.get("policy_version") or container.policies.initial_version)
            except FileNotFoundError:
                continue
            hours = policy.get("approval_sla_hours") or 0
            escalation = policy.get("approval_escalate_hours") or 0
            if hours <= 0:
                continue
            stats["scanned"] += 1
            # 业务：老单沿用原服务本地时间；不明时间不能直接判定为逾期。
            try:
                start = datetime.fromisoformat(state.get("paused_at") or row["updated_at"])
            except (TypeError, ValueError):
                continue
            elapsed = ((now or datetime.now()).astimezone() - start.astimezone()).total_seconds() / 3600
            legacy = state.get("sla") or {}
            if elapsed < hours or legacy.get("escalated_at"):
                continue
            live = _live_state(container, rid, state)
            chain = live.get("approval_chain") or []
            if not chain or live.get("process_status") != "in_review" or live.get("current_step") != step:
                continue
            approver = chain[0] if step == "review" else chain[-1]
            label = _STEP_LABELS[step]
            # 业务：审批链冻结，提醒只到当前处理人。同单两级独立计时、独立去重。
            if not legacy.get("reminded_at") and container.notify_provider.send(
                rid, approver["role"], f"报销单 {rid} {label}超时，请处理",
                f"待{label}已满 {hours} 小时，请进入审批中心处理。", recipient=approver["id"],
                event=f"remind:{step}", permission="review.decide" if step == "review" else "leader.decide",
                step=step,
            ):
                stats["reminded"] += 1
            if escalation <= 0 or elapsed < escalation:
                continue
            # 业务：链尾监督复核，单级或终审由指定财务监督。仅知会，不披露票据和金额。
            if chain[-1]["id"] != approver["id"]:
                supervisor, role, permission = chain[-1]["id"], chain[-1]["role"], "leader.decide"
            else:
                supervisor, role, permission = container.storage.get_approver_id("财务"), "财务", "payment.confirm"
            if supervisor and container.notify_provider.send(
                rid, role, f"报销单 {rid} {label}超时，请协助催办",
                f"待{label}已满 {escalation} 小时，仅供监督，审批人不变。", recipient=supervisor,
                event=f"escalate:{step}", permission=permission, step=step,
            ):
                stats["escalated"] += 1
    return stats
