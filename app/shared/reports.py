"""财务报表只排版看板投影，不再读取业务单据或计算金额。"""
from decimal import Decimal
from io import BytesIO
from math import ceil
from threading import Lock
from unicodedata import east_asian_width
from xml.sax.saxutils import escape

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import LongTable, Paragraph, SimpleDocTemplate, TableStyle

REPORT_TITLES = {None: "财务汇总", "approved": "待付款明细", "paid": "已付款明细"}
NAVY = "10283C"
TEAL = "00786C"
PDF_FONT = "FlowChinese"
_PDF_LOCK = Lock()


def _group(value):
    """与看板一致，历史未知费用组保留原值。"""
    return "差旅" if value == "travel" else value


def render_report(data: dict, file_format: str) -> bytes:
    """构造两种格式共用的列和行，汇总投影中没有单号、人员或原件。"""
    metric = data.get("metric")
    title = REPORT_TITLES[metric]
    scope = [
        title,
        f"{data['scope']}    付款月 {data['month']}    统计截至 {data['as_of'][:19].replace('T', ' ')}（北京时间）",
        f"提交部门  {data['dept'] or '全部部门'}    费用组  {_group(data['expense_group']) or '全部费用组'}",
        "仅已付款按付款月统计，审批中和待付款为当前存量。金额单位为元，付款为模拟付款。",
    ]
    if metric:
        widths = [28, 25, 16, 28, 22, 26]
        headers = ["报销单号", "有效金额（元）", "状态", "提交部门", "费用组", "付款时间（北京）"]
        rows = [
            [r["request_id"], Decimal(r["amount"]), title.removesuffix("明细"), r["dept"], _group(r["expense_group"]),
             r["payment_time"][:19].replace("T", " ") if r["payment_time"] else "—"]
            for r in data["items"]
        ]
        rows.append([f"全量合计（{data['total']} 单）", Decimal(data["total_amount"]), "", "", "", ""])
    else:
        widths = [38, 26, 46]
        headers = ["统计项目", "金额或单数", "统计口径"]
        metrics = data["metrics"]
        rows = [
            ["审批中", Decimal(metrics["in_review"]), "当前在审单有效金额（元）"],
            ["待付款", Decimal(metrics["approved"]), "已批准且尚未付款（元）"],
            ["已付款", Decimal(metrics["paid"]), data["month"] + " 付款额（元）"],
            ["需复核单数", metrics["needs_comment"], "在审且需批注，按单去重（单）"],
        ]
        rows.extend([r["month"], Decimal(r["amount"]), "近六个月已付款（元）"] for r in data["trend"])
        rows.extend([r["invoice_type"], Decimal(r["amount"]), "当月已付票种（元）"] for r in data["categories"])
        if not data["categories"]:
            rows.append(["所选月暂无付款", "", "当月已付票种（元）"])
    # 作用：清理旧数据中的 XML 非法控制字符，禁止字段内换行干扰表格布局。
    for row in [scope, *rows]:
        for i, value in enumerate(row):
            if isinstance(value, str):
                row[i] = ILLEGAL_CHARACTERS_RE.sub("�", value).replace("\r", " ").replace("\n", " ").replace("\t", " ")
    buffer = BytesIO()
    if file_format == "xlsx":
        _excel(buffer, scope, widths, headers, rows)
    else:
        # 作用：ReportLab 动态子集字体共享注册表，串行生成，避免并发文档混用字体状态。
        with _PDF_LOCK:
            _pdf(buffer, scope, widths, headers, rows)
    return buffer.getvalue()


def _excel(buffer, scope, widths, headers, rows):
    """保留数值、重复打印表头，所有外部字符串显式写成文本。"""
    book = Workbook()
    sheet = book.active
    sheet.title = scope[0]
    sheet.sheet_view.showGridLines = False
    sheet.freeze_panes = "A6"
    sheet.print_title_rows = "1:5"
    sheet.sheet_properties.pageSetUpPr.fitToPage = True
    sheet.page_setup.orientation = "landscape"
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    for i, width in enumerate(widths, 1):
        sheet.column_dimensions[get_column_letter(i)].width = width
    for n, row in enumerate([[line] for line in scope] + [headers] + rows, 1):
        if n <= 4:
            sheet.merge_cells(start_row=n, end_row=n, start_column=1, end_column=len(headers))
        height = 32 if n == 1 else 24
        color = NAVY if n == 1 else TEAL if n == 5 else "EFF6F6" if n % 2 == 0 else "FFFFFF"
        for i, value in enumerate(row, 1):
            cell = sheet.cell(n, i)
            numeric = isinstance(value, (Decimal, int))
            # 业务：Excel 只保证 15 位有效数字，超界金额保留精确的两位小数原文。
            if isinstance(value, Decimal) and abs(value) >= Decimal("10000000000000"):
                value = str(value)
            cell.value = value
            if isinstance(value, str):
                # 作用：覆盖 openpyxl 对等号、错误常量的自动识别，不拼公式或链接。
                cell.data_type = "s"
                width = sum(widths) if n <= 4 else widths[i - 1]
                units = sum(2 if east_asian_width(c) in "WFA" else 1 for c in value)
                height = max(height, 18 * ceil(units / (width - 4)) + 6)
            elif isinstance(value, Decimal):
                cell.number_format = "#,##0.00"
            cell.alignment = Alignment(horizontal="right" if numeric else "left", vertical="center", wrap_text=True)
            cell.font = Font(name="Microsoft YaHei", size=15 if n == 1 else 10, bold=n in (1, 5),
                             color="FFFFFF" if n in (1, 5) else NAVY)
            cell.fill = PatternFill("solid", fgColor=color)
        sheet.row_dimensions[n].height = height
    book.save(buffer)


def _pdf(buffer, scope, widths, headers, rows):
    """用 PyMuPDF 自带的简体中文字体嵌入字形子集，Linux 无需桌面字体。"""
    if PDF_FONT not in pdfmetrics.getRegisteredFontNames():
        import pymupdf

        pdfmetrics.registerFont(TTFont(PDF_FONT, BytesIO(pymupdf.Font("china-s").buffer)))
    doc = SimpleDocTemplate(buffer, pagesize=landscape(A4), title=scope[0], author="FlowInvoice",
                            leftMargin=30, rightMargin=30, topMargin=30, bottomMargin=40)
    style = ParagraphStyle("cell", fontName=PDF_FONT, fontSize=10, leading=15, wordWrap="CJK", textColor="#" + NAVY)
    heading = ParagraphStyle("title", parent=style, fontSize=18, leading=28, spaceAfter=4)
    story = [Paragraph(escape(line), heading if i == 0 else style) for i, line in enumerate(scope)]
    body = []
    for row in rows:
        body.append([Paragraph(escape(value), style) if isinstance(value, str) else str(value) for value in row])
    # 业务：换页重复列名，整行换页，付款时间、单号与对应金额不分离。
    table = LongTable([headers, *body], colWidths=[(doc.width - 12) * w / sum(widths) for w in widths],
                      repeatRows=1, spaceBefore=12)
    table.setStyle(TableStyle([
        ("FONT", (0, 0), (-1, -1), PDF_FONT, 10, 15),
        ("BACKGROUND", (0, 0), (-1, 0), "#" + TEAL),
        ("TEXTCOLOR", (0, 0), (-1, 0), "#FFFFFF"),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), ["#EFF6F6", "#FFFFFF"]),
        ("ALIGN", (1, 0), (1, -1), "RIGHT"), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]))

    def footer(canvas, document):
        """标明续页所属报表、月份与页码。"""
        canvas.setFont(PDF_FONT, 9)
        canvas.setFillColor("#" + NAVY)
        canvas.drawString(36, 22, "FlowInvoice    " + scope[0] + "    " + scope[1])
        canvas.drawRightString(document.pagesize[0] - 36, 22, f"第 {document.page} 页")

    doc.build([*story, table], onFirstPage=footer, onLaterPages=footer)
