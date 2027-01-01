"""生成合成票面和独立真值清单。Linux 模型测试只读清单，结果另存。"""
import argparse
import io
import json
import os
import time
import zipfile
from datetime import date
from pathlib import Path


def generate(folder: Path, font: str):
    """先固定票号、日期、含税金额和类别，再绘制票面和故障变体。"""
    import pymupdf
    from PIL import Image, ImageDraw, ImageFont

    folder.mkdir()
    day = date.today().isoformat()
    manifest = []
    for name, kind, serial, amount, expected in [
        ("clear.png", "火车票", "88012201", "528.50", "check"),
        ("tilted.jpg", "酒店发票", "88012202", "450.00", "check"),
        ("tiny.png", "火车票", "88012203", "528.50", "check"),
        ("scan.pdf", "机票", "88012204", "1021.50", "check"),
        ("layer.pdf", "酒店发票", "88012205", "450.00", "read"),
        ("hotel.xml", "酒店发票", "88012206", "450.00", "read"),
        ("train.ofd", "火车票", "88012207", "528.50", "read"),
        ("history.txt", "酒店发票", "88012208", "260.00", "duplicate"),
        ("same.xml", "酒店发票", "88012206", "450.00", "duplicate"),
        ("missing.png", "火车票", None, "528.50", "reject"),
        ("blank.png", None, None, None, "reject"),
        ("broken.pdf", None, None, None, "reject"),
        ("other.bin", None, None, None, "reject"),
        ("upper.txt", "机票", "88012214", "1021.50", "read"),
        ("conflict.txt", "火车票", "88012215", None, "reject"),
        ("bad-date.txt", "火车票", "88012216", "528.50", "reject"),
        ("partial.pdf", "机票", "88012217", None, "reject"),
        ("ambiguous.png", "火车票", "88012218", "528.50", "reject"),
        ("tax.xml", "酒店发票", "88012219", "106.00", "read"),
        ("lost-dot.txt", "机票", "88012220", "1021.50", "reject"),
    ]:
        truth = dict(invoice_no=serial, date=day if kind and name != "bad-date.txt" else None,
                     amount=amount, invoice_type=kind)
        manifest.append(dict(file=name, expected=expected, truth=truth))
        path = folder / name
        title = {"火车票": "铁路运输", "机票": "航空运输", "酒店发票": "住宿服务"}.get(kind, "")
        money = "1,021.50" if amount == "1021.50" else amount
        lines = [f"发票号码：{serial}", f"发票类型：{kind}", f"开票日期：{day}", f"项目：{title}", f"价税合计：{money}"]
        if name == "missing.png":
            lines.pop(0)
        elif name == "ambiguous.png":
            lines[0] = "发票号码：88O12218"
            lines.append("票号：88012218")
        elif name == "blank.png":
            lines = ["春季运动会", "欢迎参加"]
        elif name == "broken.pdf":
            path.write_bytes(b"%PDF-1.7\ntruncated")
            continue
        elif name == "other.bin":
            path.write_bytes(b"\xff\xfeunsupported")
            continue
        elif name == "upper.txt":
            lines += ["税额：21.50", "大写金额：壹仟零贰拾壹元伍角"]
        elif name == "conflict.txt":
            lines[-1:] = ["价税合计：528.50", "大写金额：伍佰元整"]
        elif name == "bad-date.txt":
            lines[2] = "开票日期：2026-02-30"
        elif name == "partial.pdf":
            lines[-1] = "税额：21.50"
        elif name == "lost-dot.txt":
            lines[-1:] = ["价税合计：102150", "大写金额：壹仟零贰拾壹元伍角"]
        if path.suffix == ".txt":
            path.write_text("\n".join(lines), encoding="utf-8")
        elif path.suffix in {".xml", ".ofd"}:
            tax = "<TaxAmount>6.00</TaxAmount><Amount>100.00</Amount>" if name == "tax.xml" else ""
            xml = (f"<Invoice><InvoiceNo>{serial}</InvoiceNo><InvoiceDate>{day}</InvoiceDate>"
                   f"<InvoiceKind>{kind}</InvoiceKind>{tax}<Total>{amount}</Total><Name>{title}</Name></Invoice>")
            if path.suffix == ".ofd":
                with zipfile.ZipFile(path, "x") as z:
                    z.writestr("OFD.xml", "<OFD/>")
                    z.writestr("Doc_0/Attachs/Invoice.xml", xml)
            else:
                path.write_text(xml, encoding="utf-8")
        elif name in {"layer.pdf", "partial.pdf"}:
            with pymupdf.open() as doc:
                page = doc.new_page()
                for i, line in enumerate(lines):
                    page.insert_text((50, 100 + i * 60), line, fontname="china-s", fontsize=22)
                doc.save(path)
        else:
            img = Image.new("RGB", (1000, 620), "white")
            draw = ImageDraw.Draw(img)
            draw.rectangle((24, 24, 976, 596), outline="#ac6565", width=3)
            face = ImageFont.truetype(font, 44)
            for i, line in enumerate(lines):
                draw.text((90, 60 + i * 86), line, font=face, fill="#16212b")
            if name == "tilted.jpg":
                img = img.rotate(5, expand=True, fillcolor="white", resample=Image.Resampling.BICUBIC)
            elif name == "tiny.png":
                img = img.resize((142, 88))
            if name == "scan.pdf":
                with pymupdf.open() as doc:
                    page = doc.new_page(width=480, height=298)
                    buf = io.BytesIO()
                    img.save(buf, format="PNG")
                    page.insert_image(page.rect, stream=buf.getvalue())
                    doc.save(path)
            else:
                img.save(path)
    (folder / "expected.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")


def measure(folder: Path, output: Path):
    """在无外网的非 root Linux 容器内比较每份样本，查重另走真实入池链路。"""
    import resource
    import platform
    from importlib.metadata import version
    from app.tools.ocr_tool import OcrTool, PaddleOcrProvider, OcrFailedError

    assert os.getuid() != 0 and not output.exists()
    provider = PaddleOcrProvider()
    tool = OcrTool(image_ocr=provider)
    start = time.perf_counter()
    provider._load()
    info = dict(load=round(time.perf_counter() - start, 3), uid=os.getuid(), python=platform.python_version(),
                packages={pkg: version(pkg) for pkg in ("paddleocr", "paddlepaddle", "paddlex", "pymupdf", "Pillow")})
    records = json.loads((folder / "expected.json").read_text(encoding="utf-8"))
    for row in records + [dict(records[0])]:
        start = time.perf_counter()
        try:
            data = tool.extract(str(folder / row["file"]))
            actual = {k: data[k] for k in row["truth"]}
            actual["amount"] = f"{actual['amount']:.2f}"
            row.update(actual=actual, method=data["method"])
        except OcrFailedError as exc:
            row.update(error=str(exc), field=exc.field)
        row.update(seconds=round(time.perf_counter() - start, 3),
                   matches={k: row.get("actual", {}).get(k) == v for k, v in row["truth"].items() if v is not None})
        print(row["file"], row.get("error", row["matches"]), row["seconds"], flush=True)
    info.update(repeat=row, records=records, peak_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    output.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("--font", default="msyh.ttc")
    parser.add_argument("--measure", type=Path)
    args = parser.parse_args()
    if args.measure:
        measure(args.folder, args.measure)
    else:
        generate(args.folder, args.font)
