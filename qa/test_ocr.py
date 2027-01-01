"""S16-08 关键字段和模型异常回归。真实权重、耗时另由 qa.ocr_samples 实测。"""
from concurrent.futures.process import BrokenProcessPool
from threading import Event
from unittest.mock import Mock, patch

import pytest

from app.shared.policies.errors import OcrFailedError
from app.tools.ocr_tool import OcrTool, PaddleOcrProvider, _parse_amount


def test_same_invoice_keeps_first_valid_upload():
    """后上传的同号票先识别完成，审批原件、金额和发票池仍须对应首张合格票。"""
    from app.graphs import batch

    container = Mock(amount_threshold=0.1)
    container.policies.load.return_value = {}
    container.verify_tool.check.return_value = {"verified": True}
    container.storage.add_invoice.side_effect = [True, False]
    container.storage.find_invoice.return_value = {"request_id": "joint"}
    container.object_storage.get.side_effect = lambda key: key.encode()
    container.ocr.extract_bytes.side_effect = lambda raw: {
        "invoice_no": "88012206", "date": "2026-08-01", "invoice_type": "酒店发票",
        "amount": {b"invalid": 0, b"first": 450.01, b"second": 450.02}[raw],
    }
    inputs = [{"object_key": key} for key in ("invalid", "first", "second")]
    finished = Event()
    process = batch.process_ticket

    def reverse_finish(container, request_id, business_type, item, policy):
        """用事件保证后票先完成，避免通过睡眠猜测线程先后。"""
        if item["object_key"] == "first":
            assert finished.wait(5)
        result = process(container, request_id, business_type, item, policy)
        if item["object_key"] == "second":
            finished.set()
        return result

    with patch.object(batch, "process_ticket", reverse_finish):
        state = batch.run_process_batch(container, {"request_id": "joint", "invoice_inputs": inputs})
    assert [r["upload_index"] for r in state["tickets"]] == [2]
    assert state["total_amount"] == 450.01
    assert [(r["upload_index"], r["category"]) for r in state["rejected"]] == [
        (1, "invalid_amount"), (3, "duplicate_invoice")]
    assert [c.args[0]["file_key"] for c in container.storage.add_invoice.call_args_list] == ["first", "second"]


@pytest.mark.parametrize("amount", ["NaN", "1e3", "528,50", "52 850", "52.850", "￥", "1.02.50", "壹佰佰元整"])
def test_bad_amount(amount):
    """非法数值不能被当作正常分位金额。"""
    with pytest.raises(OcrFailedError) as error:
        _parse_amount(amount)
    assert error.value.field == "amount"


@pytest.mark.parametrize("change,field", [
    ("发票号码：", "invoice_no"), ("发票号码：12345678\n票号：87654321", "invoice_no"),
    ("开票日期：2026-02-30", "date"), ("金额：528.50\n大写金额：伍佰元整", "amount"),
    ("金额：528.50\n票价：52850", "amount"), ("税额：12.50", "amount"),
    ("金额：100.00\n税额：6.00", "amount"),
])
def test_unsafe_text(change, field):
    """空字段不得跨行读取，存在冲突不得按标签顺序放行。"""
    lines = {"invoice_no": "发票号码：12345678", "date": "开票日期：2026-08-01",
             "amount": "金额：528.50", "invoice_type": "票种：机票", "title": "项目：航空运输"}
    lines[field] = change
    with pytest.raises(OcrFailedError) as error:
        OcrTool().extract_bytes("\n".join(lines.values()).encode())
    assert error.value.field == field


def test_tax_and_upper():
    """大小写相符、千分位及税额分列，不能把出租车行程单分作机票。"""
    text = "发票号码：12345678\n票种：打车行程单\n项目：出租车\n开票日期：2026年8月1日\n税额：21.50\n价税合计：￥1,021.50\n大写金额：壹仟零贰拾壹元伍角"
    data = OcrTool().extract_bytes(text.encode())
    assert (data["amount"], data["tax_amount"], data["invoice_type"]) == (1021.5, 21.5, "打车行程单")


@pytest.mark.parametrize("failure", [RuntimeError("private path"), MemoryError()])
def test_provider_unavailable(failure):
    """注入模型失败，保留安全报错，非 OCR 格式继续解析。"""
    provider = PaddleOcrProvider()
    provider._load = Mock(side_effect=failure)
    with pytest.raises(OcrFailedError) as error:
        provider.recognize("unused")
    assert "private" not in str(error.value)
    xml = "<Invoice><InvoiceNo>12345678</InvoiceNo><InvoiceKind>机票</InvoiceKind><Total>21.5</Total><Name>航空</Name><InvoiceDate>2026-08-01</InvoiceDate></Invoice>"
    assert OcrTool(image_ocr=provider).extract_bytes(xml.encode())["amount"] == 21.5


def test_low_confidence():
    """低分文本不可仅凭一串看似正确的数字放行。"""
    with pytest.raises(OcrFailedError):
        PaddleOcrProvider._read_rows([dict(rec_texts=["票号：12345678"], rec_scores=[0.4], rec_boxes=[[1, 1, 2, 2]])])


def test_isolated_ocr_recovers_after_worker_exit():
    """进程中断时明确拒收，下一张票新建预测进程，正常退出时回收。"""
    provider = PaddleOcrProvider(isolate=True)
    failed, fresh = Mock(), Mock()
    failed.submit.return_value.result.side_effect = BrokenProcessPool("private")
    fresh.submit.return_value.result.return_value = "合成票"
    with patch("app.tools.ocr_tool.ProcessPoolExecutor", side_effect=[failed, fresh]) as create:
        with pytest.raises(OcrFailedError, match="识别进程不可用"):
            provider.recognize("failed.png")
        failed.shutdown.assert_called_once_with(wait=False)
        assert provider.recognize("next.png") == provider.recognize("same-worker.png") == "合成票"
        assert create.call_count == 2
        provider.close()
        fresh.shutdown.assert_called_once_with()


def test_isolated_ocr_without_models(monkeypatch, api_batch):
    """真实 spawn 在无模型时返回可操作的拒收原因，不下载权重或泄露临时路径。"""
    monkeypatch.setenv("FLOWINVOICE_OCR_OFFLINE", "1")
    monkeypatch.setenv("PADDLE_PDX_CACHE_HOME", str(api_batch / "empty-model-cache"))
    provider = PaddleOcrProvider(isolate=True)
    try:
        with pytest.raises(OcrFailedError, match="离线缓存不完整") as error:
            provider.recognize("private.png")
        assert "private" not in str(error.value)
    finally:
        provider.close()


@pytest.mark.parametrize("extra,field", [
    ("<totalAmount>52850</totalAmount>", "amount"),
    ("<invoiceNo>88889999</invoiceNo>", "invoice_no"),
])
def test_conflicting_attachment(extra, field):
    """损坏的结构化附件不能由可识别的 PDF 文本层掩盖。"""
    import pymupdf

    xml = (f"<Invoice><InvoiceNo>12345678</InvoiceNo><InvoiceKind>机票</InvoiceKind>{extra}"
           "<Total>528.50</Total><Name>航空</Name><InvoiceDate>2026-08-01</InvoiceDate></Invoice>")
    with pymupdf.open() as doc:
        page = doc.new_page()
        for i, line in enumerate(["发票号码：12345678", "票种：机票", "开票日期：2026-08-01", "票价：528.50", "项目：航空"]):
            page.insert_text((30, 30 + i * 40), line, fontname="china-s")
        doc.embfile_add("invoice.xml", xml.encode())
        with pytest.raises(OcrFailedError) as error:
            OcrTool().extract_bytes(doc.tobytes())
        assert error.value.field == field
