"""读回固定四票或 Linux 联合验收的浏览器下载，按看板逐项对账。"""
import json
import re
import sqlite3
import sys
from contextlib import closing
from decimal import Decimal
from pathlib import Path

import pymupdf
from openpyxl import load_workbook

from scripts.seed_demo import BATCHES, ROOT


def check_downloads(batch: str):
    """只读取指定的独立测试目录，结果首次写入。"""
    joint = bool(re.fullmatch(r"s16-ocr-[a-f0-9]{12}", batch))
    assert joint or re.fullmatch(r"[0-9]{8}-s16-09-[a-f0-9]{10}", batch)
    directory = BATCHES / batch
    output = ROOT / "output/playwright" / ("s16-10" if joint else "s16-09") / batch
    checks = json.loads((output / "checks.json").read_text(encoding="utf-8"))
    count = 6 if "load" in checks else 5
    assert checks["batch"] == batch and len(checks["reports"]) == (count if joint else 14)
    results = {}
    for name, data in checks["reports"].items():
        assert re.fullmatch("[a-z0-9-]+", name)
        book = load_workbook(directory / (name + ".xlsx"))
        assert len(book.sheetnames) == 1
        sheet = book.active
        assert not any(c.data_type in {"e", "f"} or c.hyperlink for row in sheet for c in row)
        with pymupdf.open(directory / (name + ".pdf")) as doc:
            text = "".join(p.get_text() for p in doc)
            assert all(not p.get_links() for p in doc)
            assert "�" not in text and sheet.title in text
            if joint:
                # 作用：按页实际渲染，供复核中文显示、金额列和分页，不截取业务页面或原件。
                for page in doc:
                    page.get_pixmap().save(output / f"{name}-{page.number + 1}.png")
        for field in (data["month"], data["dept"] or "全部部门", "差旅" if data["expense_group"] else "全部费用组"):
            assert field in text and field in str(list(sheet.values)[:4])
        rows = list(sheet.values)[5:]
        if "metric" in data:
            ids = [r["request_id"] for r in data["items"]]
            assert [r[0] for r in rows[:-1]] == ids == re.findall(r"REIM[0-9]{8}-[0-9]+", text)
            assert len(ids) == data["total"] and sum(Decimal(str(r[1])) for r in rows[:-1]) == Decimal(data["total_amount"])
            expected = [r["amount"] for r in data["items"]] + [data["total_amount"]]
            assert f"全量合计（{len(ids)} 单）" in text
            for row, item in zip(rows, data["items"]):
                stamp = item["payment_time"][:19].replace("T", " ") if item["payment_time"] else "—"
                assert row[3:] == (item["dept"], "差旅", stamp) and stamp in text
                status = {"approved": "待付款", "paid": "已付款"}[item["status"]]
                assert row[2] == status
                assert "\n".join([row[0], item["amount"], status, *row[3:]]) in text
        else:
            assert "REIM" not in text + str(rows)
            metrics = data["metrics"]
            assert rows[3][1] == metrics["needs_comment"] and f"需复核单数\n{rows[3][1]}\n" in text
            expected = [metrics[k] for k in ("in_review", "approved", "paid")]
            expected.extend(r["amount"] for r in data["trend"] + data["categories"])
            labels = [r["month"] for r in data["trend"]] + [r["invoice_type"] for r in data["categories"]]
            assert [r[0] for r in rows[4:] if r[1] is not None] == labels and all(s in text for s in labels)
            rows = rows[:3] + rows[4:]
        # 作用：同时核对 PDF 可见文字、Excel 数值及看板原始两位小数，任一行差一分就失败。
        pdf = re.findall(r"(?m)^-?[0-9]+\.[0-9]{2}$", text)
        excel = [f"{Decimal(str(r[1])):.2f}" for r in rows if r[1] is not None]
        assert pdf == excel == expected, name
        results[name] = {"amounts_per_format": len(expected), "difference_cents": 0}
    if joint:
        # 业务：Linux 端停服后只读核对实绩、审计与双库，Windows 端不复制数据库。
        assert checks["integrity"] == checks["foreign_keys"] == "ok" and not checks["health"]["failures"]
        with (output / "reports.json").open("x", encoding="utf-8") as file:
            json.dump({"batch": batch, "reports": results}, file, indent=2)
        print(batch, count * 2, "份下载，逐项差额 0 分，双库检查通过")
        return
    with closing(sqlite3.connect((directory / "flowinvoice.db").as_uri() + "?mode=ro", uri=True)) as db:
        audits = db.execute("SELECT actor, result, count(*) FROM auth_audit WHERE action='dashboard.export' "
                            "OR target='/api/dashboard/export' GROUP BY actor, result ORDER BY actor, result").fetchall()
        assert audits == [("1001", "denied", 6), ("3001", "success", 26), ("4001", "denied", 4), ("4001", "success", 2)]
    for filename in ("flowinvoice.db", "checkpoints.sqlite"):
        with closing(sqlite3.connect((directory / filename).as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
    with (output / "reports.json").open("x", encoding="utf-8") as file:
        json.dump({"batch": batch, "reports": results, "audit": audits}, file, indent=2)
    print(batch, "28 份下载，逐项差额 0 分，成功 28 次、越权拒绝 10 次，双库检查通过")


if __name__ == "__main__":
    check_downloads(sys.argv[1])
