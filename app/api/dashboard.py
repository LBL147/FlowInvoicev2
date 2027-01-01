"""看板只读接口，使用业务会话和实时单据投影。"""
from time import time
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from app.api.auth import CurrentUser, check_business_session, require_permission
from app.api.schemas import DashboardDetails, DashboardExport, DashboardFilters, DashboardOverview, DashboardQuery
from app.api.service import _live_state
from app.shared.analytics import dashboard, drilldown_metrics
from app.shared.reports import REPORT_TITLES, render_report

router = APIRouter(prefix="/api/dashboard", tags=["财务看板"], dependencies=[Depends(check_business_session)])
REPORT_TYPES = {"pdf": "application/pdf", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}


def _states(request: Request):
    """终态以业务行为准，在途从检查点取当前步骤，与原单列表一致。"""
    container = request.app.state.container
    for row in container.storage.dashboard_states():
        yield _live_state(container, row["request_id"], row)


@router.get("/overview", response_model=DashboardOverview)
def overview(request: Request, user: CurrentUser, filters: Annotated[DashboardFilters, Query()]):
    """公司授权汇总，单独列出允许点击的指标。"""
    require_permission(user, "dashboard.overview")
    return dashboard(_states(request), user, **filters.model_dump())


def _authorize(user, metric):
    """下钻与导出逐一授权，禁止截取部分审单冒充公司明细。"""
    require_permission(user, "dashboard.overview")
    if metric is not None and metric not in drilldown_metrics(user):
        raise HTTPException(403, "当前账号无权查询该指标明细")


@router.get("/details", response_model=DashboardDetails)
def details(request: Request, user: CurrentUser, query: Annotated[DashboardQuery, Query()]):
    """按指标查询单页财务明细。"""
    _authorize(user, query.metric)
    return dashboard(_states(request), user, **query.model_dump())


@router.post("/export", response_class=Response, responses={200: {"content": {
    mime: {"schema": {"type": "string", "format": "binary"}} for mime in REPORT_TYPES.values()
}}})
def export_report(request: Request, user: CurrentUser, query: DashboardExport):
    """生成单份汇总或全量明细，权限不足由统一访问审计记录。"""
    _authorize(user, query.metric)
    excel = query.format == "xlsx"
    # 业务：仅留格式、范围类型和月份，管理员不能从审计反查报销单、金额或自由输入。
    summary = " · ".join([
        ("Excel " if excel else "PDF ") + REPORT_TITLES[query.metric],
        "指定部门" if query.dept else "全部部门", "指定费用组" if query.expense_group else "全部费用组",
    ])
    audit = request.app.state.container.storage.record_audit
    try:
        data = dashboard(_states(request), user, page_size=None, **query.model_dump(exclude={"format"}))
        content = render_report(data, query.format)
    except Exception as exc:
        audit(int(time()), user.employee_id, "dashboard.export", query.month, "failed", summary)
        raise HTTPException(500, "报表生成失败，请稍后重试") from exc
    # 作用：审计落库成功后才交付文件，响应不进共享缓存，文件名只用已校验枚举和月份。
    audit(int(time()), user.employee_id, "dashboard.export", query.month, "success", summary)
    filename = f"FlowInvoice-{query.month}-{query.metric or 'overview'}.{query.format}"
    return Response(content, media_type=REPORT_TYPES[query.format], headers={
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Disposition": f'attachment; filename="{filename}"',
    })
