"""看板只读接口，使用业务会话和实时单据投影。"""
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from app.api.auth import CurrentUser, check_business_session, require_permission
from app.api.schemas import DashboardDetails, DashboardFilters, DashboardOverview, DashboardQuery
from app.api.service import _live_state
from app.shared.analytics import dashboard, drilldown_metrics

router = APIRouter(prefix="/api/dashboard", tags=["财务看板"], dependencies=[Depends(check_business_session)])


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


@router.get("/details", response_model=DashboardDetails)
def details(request: Request, user: CurrentUser, query: Annotated[DashboardQuery, Query()]):
    """汇总、财务明细和所选指标逐一授权，禁止截取部分审单冒充公司明细。"""
    require_permission(user, "dashboard.overview")
    require_permission(user, "dashboard.details")
    if query.metric not in drilldown_metrics(user):
        raise HTTPException(403, "当前账号无权查询该指标明细")
    return dashboard(_states(request), user, **query.model_dump())
