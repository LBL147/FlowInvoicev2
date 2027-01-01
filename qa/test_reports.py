"""S16-09 财务报表的真实授权和读回测试。PYTEST_DONT_REWRITE 避免回显会话。"""
from decimal import Decimal
from io import BytesIO
from unittest.mock import patch

import pymupdf
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app.api.auth import handle_access_error
from app.api.dashboard import router
from app.shared.analytics import dashboard
from app.shared.reports import render_report
from qa.test_users import directory, sign_in

EXPORT = "/api/dashboard/export"
FILTERS = {"month": "2027-01", "dept": "财务核对部", "expense_group": "travel"}


def test_report_access_and_audit(directory):
    """校验拒绝、成功、生成失败审计和静态汇总的字段边界。"""
    app, admin, _, password = directory
    app.include_router(router)
    app.add_exception_handler(HTTPException, handle_access_error)
    # 作用：directory 已发起管理员登录，重建测试应用的中间件栈以装入正式拒绝审计。
    app.middleware_stack = None
    body = dict(FILTERS, format="xlsx")
    assert TestClient(app).post(EXPORT, json=body).status_code == 401
    employee = sign_in(app, "1001", password)
    leader = sign_in(app, "4001", password)
    finance = sign_in(app, "3001", password)
    for client in (admin, employee):
        for metric in (None, "paid", "approved"):
            assert client.post(EXPORT, json=dict(body, metric=metric)).status_code == 403
    assert finance.post(EXPORT, json=body, headers={"X-CSRF-Token": "invalid"}).status_code == 403
    for metric in ("in_review", "needs_comment"):
        assert finance.post(EXPORT, json=dict(body, metric=metric)).status_code == 403
    for extra in (dict(month="2027-13"), dict(page=1), dict(page_size=1), dict(format="csv"), dict(total=1)):
        assert finance.post(EXPORT, json={**body, **extra}).status_code == 422
    for fmt in ("pdf", "xlsx"):
        assert leader.post(EXPORT, json=dict(body, format=fmt, metric="paid")).status_code == 403
        response = leader.post(EXPORT, json=dict(body, format=fmt))
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert response.headers["content-disposition"].endswith(f'overview.{fmt}"')
        assert response.content.startswith(b"PK" if fmt == "xlsx" else b"%PDF")
    with patch("app.api.dashboard.render_report", side_effect=ValueError("private")):
        response = finance.post(EXPORT, json=dict(body, metric="approved"))
        assert response.status_code == 500 and "private" not in response.text
    audit = admin.get("/api/admin/audit", params={"action": "dashboard.export"}).json()
    assert audit["total"] == 3 and FILTERS["dept"] not in str(audit)
    assert all(r["target"] == "2027-01" and not r["bill"] for r in audit["items"])
    assert {(r["actor"], r["result"], r["summary"]) for r in audit["items"]} == {
        ("4001", "success", f"{fmt} 财务汇总 · 指定部门 · 指定费用组") for fmt in ("Excel", "PDF")
    } | {("3001", "failed", "Excel 待付款明细 · 指定部门 · 指定费用组")}
    denied = admin.get("/api/admin/audit", params={"action": "access", "actor": "1001"}).json()
    assert denied["total"] == 3 and all(r["target"] == "财务报表" for r in denied["items"])


def test_report_pagination(directory):
    """在 SQLite 中写入超过明细 API 最大页的合成样本，按分核对跨年两侧和续页。"""
    app, _, _, password = directory
    app.include_router(router)
    storage = app.state.container.storage
    finance = sign_in(app, "3001", password)
    for i in range(105):
        row = dict(request_id=f"REIM20270101-{i:03}", process_status="paid", total_amount="0.01",
                   employee_dept_snapshot=FILTERS["dept"], business_type="travel",
                   invoice_input={"employee_id": "1001"}, invoice_data={"invoice_type": "住宿费", "amount": "0.01"},
                   payment={"time": "2026-12-31T16:00:00Z"}, object_key="private")
        if i == 102:
            row["payment"]["time"] = "2026-12-31T15:59:59Z"
        elif i == 103:
            row["employee_dept_snapshot"] = "其他部门"
        elif i == 104:
            row["business_type"] = "旧费用组"
        storage.upsert_request(row["request_id"], row, "paid", "done")
    overview = finance.get("/api/dashboard/overview", params=FILTERS).json()
    assert overview["metrics"]["paid"] == "1.02" and overview["trend"][-2]["amount"] == "0.01"
    body = dict(FILTERS, metric="paid")
    ids = [f"REIM20270101-{i:03}" for i in reversed(range(102))]
    xlsx = finance.post(EXPORT, json=dict(body, format="xlsx")).raise_for_status()
    sheet = load_workbook(BytesIO(xlsx.content)).active
    rows = list(sheet.values)[5:]
    assert [r[0] for r in rows[:-1]] == ids
    assert sum(Decimal(str(r[1])) for r in rows[:-1]) == Decimal(str(rows[-1][1])) == Decimal("1.02")
    assert "private" not in str(rows) and sheet["B6"].number_format == "#,##0.00"
    pdf = finance.post(EXPORT, json=dict(body, format="pdf")).raise_for_status()
    with pymupdf.open(stream=pdf.content, filetype="pdf") as doc:
        assert len(doc) > 2
        text = ""
        for i, page in enumerate(doc, 1):
            page_text = page.get_text()
            assert f"第 {i} 页" in page_text and "报销单号" in page_text
            assert any(f[1] == "ttf" and doc.extract_font(f[0])[3] for f in page.get_fonts())
            text += page_text
        assert "全量合计（102 单）" in text and "1.02" in text and "private" not in text
        assert text.count("0.01") == 102 and all(text.count(rid) == 1 for rid in ids)


def test_untrusted_text_and_precision():
    """部门、费用组、票种和单号不能变成公式、外链或 PDF 标签。"""
    from types import SimpleNamespace

    user = SimpleNamespace(permissions=["dashboard.overview", "dashboard.details", "requests.finance"])
    values = ["=1+2", "+SUM(A1)", "-23", "@SUM(A1)", "#REF!", "<a href='x'>中文</a>", " =1+1", "\t=2+3"]
    rows = [dict(request_id=v, process_status="paid", employee_dept_snapshot=v, business_type=v,
                 invoice_input={"employee_id": "1001"}, invoice_data={"invoice_type": v, "amount": "0.10"},
                 payment={"time": "2027-01-01T00:00:00"}) for v in values]
    for metric in (None, "paid"):
        data = dashboard(rows, user, month="2027-01", metric=metric, page_size=None)
        book = load_workbook(BytesIO(render_report(data, "xlsx")))
        assert len(book.sheetnames) == 1
        sheet = book.active
        assert all(c.data_type not in ("f", "e") and not c.hyperlink for row in sheet for c in row)
        assert {v.replace("\t", " ") for v in values} <= {r[0].value for r in sheet}
        with pymupdf.open(stream=render_report(data, "pdf"), filetype="pdf") as doc:
            assert "中文" in "".join(p.get_text() for p in doc) and not any(p.get_links() for p in doc)
    rows[0]["invoice_data"]["amount"] = "12345678901234.56"
    data = dashboard(rows, user, month="2027-01", metric="paid")
    sheet = load_workbook(BytesIO(render_report(data, "xlsx"))).active
    assert sheet["B6"].value == "12345678901234.56" and sheet["B7"].value == 0.1
