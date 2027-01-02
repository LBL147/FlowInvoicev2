"""S01 差旅样本。仓库根目录运行 python -m scripts.seed_demo --batch rehearsal。"""
import argparse
import json
import os
import re
import sys
from datetime import date, datetime, timedelta
from getpass import getpass
from pathlib import Path
from types import SimpleNamespace
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
BATCHES = ROOT / ".flowinvoice" / "batches"


def configure_demo(directory: Path) -> None:
    """在导入 app 前选定本批 SQLite、原件和离线运行方式。"""
    # 作用：解析符号链接和目录联接后再检查，不能让批次指向工作区的业务目录。
    directory = directory.resolve()
    if directory.parent != BATCHES.resolve() or directory == (ROOT / "data").resolve():
        raise RuntimeError("拒绝启动：演示目录必须是独立批次")
    # 作用：覆盖当前进程和 .env 中的外部服务设置，不改本机配置或 OCR 缓存。
    os.environ.update(
        PYTHON_DOTENV_DISABLED="1",
        FLOWINVOICE_DATA_DIR=str(directory),
        FLOWINVOICE_LOG_DIR=str(directory / "logs"),
        FLOWINVOICE_PG_DSN="",
        FLOWINVOICE_RAG_VECTOR_DSN="",
        FLOWINVOICE_MINIO_ENDPOINT="",
        FLOWINVOICE_ASYNC="0",
        FLOWINVOICE_REDIS_DSN="memory://",
        FLOWINVOICE_LLM_API_KEY="",
        FLOWINVOICE_RAG_ENABLED="1",
    )
    # 业务：spawn 会先导入测试模块，若配置已被间接缓存，修改环境变量无法切库。
    # 作用：在创建容器、装配日志和启动 lifespan 前校验实际生效的全部存储路径。
    from app.core import config

    paths = (
        (config.DB_PATH, "flowinvoice.db"),
        (config.DB_PATH.parent / "checkpoints.sqlite", "checkpoints.sqlite"),
        (config.UPLOAD_DIR, "uploads"),
        (config.OBJECT_DIR, "objects"),
        (config.LOG_DIR, "logs"),
    )
    is_local = config.REDIS_DSN == "memory://" and not any((
        config.STORAGE_DSN, config.RAG_VECTOR_DSN, config.MINIO_ENDPOINT, config.ASYNC_ENABLED, config.LLM_API_KEY,
    ))
    if not is_local or config.DATA_DIR != directory or any(path.resolve() != directory / name for path, name in paths):
        raise RuntimeError("拒绝启动：配置与独立批次不匹配，请在新进程中先配置批次")


def write_tickets(folder: Path, batch: str, day: str, company: str, passenger: str = "张三") -> list[dict]:
    """生成同一天的四张模拟票，清单顺序即主案例上传顺序。"""
    folder.mkdir()
    # 业务：C 用一晚的数电票明细，D 与历史直报共用同一文件和票号。
    samples = [
        ("A-去程火车票.txt", "528.50", """发票号码: {number}
发票类型: 铁路电子客票
乘车日期: {day}
车次: G123
发站: 北京南
到站: 上海虹桥
席别: 二等座
乘车人: {passenger}
票价: {amount} 元
"""),
        ("B-返程机票.txt", "1021.50", """票号: {number}
票种: 航空运输电子客票行程单
行程日期: {day}
票价: {amount} 元
行程: 上海虹桥-北京首都 经济舱
"""),
        ("C-住宿数电票.xml", "450.00", """<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:cn:gov:tax:einv">
  <InvoiceNo>{number}</InvoiceNo>
  <InvoiceDate>{day}</InvoiceDate>
  <InvoiceKind>电子发票（普通发票）</InvoiceKind>
  <BuyerName>{company}</BuyerName>
  <SellerName>上海某某酒店管理有限公司</SellerName>
  <Total>{amount}</Total>
  <InvoiceItems>
    <InvoiceItem>
      <Name>住宿服务费</Name>
      <Quantity>1</Quantity>
      <Price>{amount}</Price>
      <Amount>{amount}</Amount>
    </InvoiceItem>
  </InvoiceItems>
</Invoice>
"""),
        ("D-历史重复票.txt", "260.00", """发票号码: {number}
发票类型: 出租车发票
开票日期: {day}
项目: 出租车服务
金额: {amount} 元
"""),
    ]
    # 业务：模拟验真将含 INVALID 的票号判为假票。用批次名不允许的点分隔保留字，避免与其他批次重号。
    prefix = batch.replace("INVALID", "IN.VALID")
    tickets = []
    for name, amount, template in samples:
        number = f"{prefix}-{name[0]}"
        content = template.format(number=number, day=day, amount=amount, company=escape(company), passenger=passenger)
        (folder / name).write_text(content, encoding="utf-8")
        tickets.append({"file": name, "invoice_no": number, "amount": amount})
    return tickets


def read_demo_password() -> str:
    """交互终端隐藏输入，自动化通过匿名管道传入一次性口令。"""
    # 作用：Windows 的 getpass 直接读取控制台，重定向时改读标准输入，不回显。
    if not sys.stdin.isatty():
        return sys.stdin.readline().rstrip("\r\n")
    return getpass("设置本批次六个模拟账号的初始口令（至少 12 个字符，不回显）：")


def seed_dashboard(container, directory: Path, today: date, company: str, participant) -> dict:
    """为新批次生成研发部两笔直报，分别在上月最后一秒和当月零点付款。"""
    from unittest.mock import patch

    from app.api.service import decide, pay, start_reimbursement
    from app.core.ids import new_sequence
    from app.shared.analytics import BUSINESS_TZ

    boundary = datetime(today.year, today.month, 1, tzinfo=BUSINESS_TZ)
    submitted = boundary - timedelta(hours=2)
    folder = directory / "dashboard-tickets"
    tickets = write_tickets(folder, directory.name + "-D01", submitted.date().isoformat(), company, passenger="周八")
    cashier = participant(container.users.get_approver("财务")["id"])
    samples = {}
    for name, batch, paid_at in (
        ("previous", tickets[3:], boundary - timedelta(seconds=1)),
        ("cross_month", tickets[:3], boundary),
    ):
        # 作用：票号独立，样本在单独目录，主案例四票及 1,800 元申请留给用户。
        inputs = []
        for ticket in batch:
            path = folder / ticket["file"]
            with path.open("rb") as source:
                invoice = container.uploader.save_and_parse(
                    source, path.name, employee_id="1002", direction="travel", mode="direct", purpose="跨月差旅",
                )
            inputs.append({**invoice.to_dict(), "file_name": path.name})
        rid = f"REIM{submitted:%Y%m%d}-{new_sequence()}"
        # 业务：仅建批进程模拟历史时钟，审批、付款、入池和检查点仍由原服务写入。
        with patch("app.adapters.storage._now", return_value=submitted.isoformat()), \
                patch("app.api.service.datetime") as clock, patch("app.graphs.router_graph.datetime") as review:
            clock.now.return_value = submitted
            state = start_reimbursement(container, inputs, rid)
            for step, node in enumerate(state["approval_chain"], 1):
                review.now.return_value = submitted + timedelta(minutes=step)
                decide(container, rid, "approve", "已核对跨月差旅，批准", participant(node["id"]))
        with patch("app.adapters.storage._now", return_value=paid_at.isoformat()), \
                patch("app.api.service.datetime") as clock:
            clock.now.return_value = paid_at
            paid = pay(container, rid, "跨月模拟付款", cashier)
        samples[name] = {
            "request_id": rid, "created_at": submitted.isoformat(), "payment_time": paid["payment"]["time"],
            "amount": f"{paid['total_amount']:.2f}", "tickets": len(paid["tickets"]),
            "records": len(container.storage.list_approval_records(rid)),
        }
    return samples


def seed_batch(directory: Path, today: date, *, with_accounts: bool = False, with_dashboard: bool = False) -> None:
    """先建唯一的出差申请，再通过现有流程办结历史直报，保留目标单待提交。"""
    # 作用：直接从测试调用也必须先验证配置，不能只在命令行入口做隔离。
    configure_demo(directory)
    from app.adapters.org import load_org_data
    from app.api.service import decide, pay, start_reimbursement
    from app.shared.access import permissions_for_roles
    from app.shared.analytics import dashboard
    from app.container import build_container
    from app.core.config import DEMO_EMPLOYEE_ID
    from app.core.ids import new_request_id

    container = build_container()
    # 业务：只在显式创建新演示批次时初始化口令，启动已有批次不需要再次提供。
    roles = load_org_data()["account_roles"]
    if with_accounts:
        password = read_demo_password()
        container.access.seed_demo_accounts(roles, password)
    # 业务：先于 FastAPI lifespan 建立覆盖当天的申请，防止自动补入 2,000 元默认申请。
    advance = container.advances.create(
        employee_id=DEMO_EMPLOYEE_ID, direction="travel", start_date=today.isoformat(),
        end_date=(today + timedelta(days=4)).isoformat(), estimated_amount=1800.0,
        purpose=f"上海客户拜访（{directory.name}）",
    )
    folder = directory / "tickets"
    company = container.policies.load("travel")["company_name"]
    tickets = write_tickets(folder, directory.name, today.isoformat(), company)

    # 业务：只用 D 走独立直报，真实占用活动票号，既不占申请预算也不留审批待办。
    history = folder / tickets[-1]["file"]
    with history.open("rb") as source:
        invoice = container.uploader.save_and_parse(
            source, history.name, employee_id=DEMO_EMPLOYEE_ID,
            direction="travel", mode="direct", purpose="历史市内交通直报",
        )
    request_id = new_request_id()
    state = start_reimbursement(container, {**invoice.to_dict(), "file_name": history.name}, request_id)
    if state["process_status"] != "in_review":
        raise RuntimeError(f"历史票未进入审批：{state.get('return_reason')}")
    # 作用：仅离线种历史单时从组织配置解析身份和权限，无账号批次也走同一服务授权。
    def participant(employee_id):
        """取演示历史单参与人的初始权限。"""
        return SimpleNamespace(employee_id=employee_id, permissions=permissions_for_roles(roles[employee_id]))

    decide(container, request_id, "approve", "历史票据核对通过", participant(state["approval_chain"][0]["id"]))
    pay(container, request_id, "历史直报模拟付款", participant(container.users.get_approver("财务")["id"]))

    samples = seed_dashboard(container, directory, today, company, participant) if with_dashboard else {}
    # 业务：用出纳实际范围生成提交前基线，预算从占用台账读取。
    baseline = dashboard(container.storage.dashboard_states(), participant(container.users.get_approver("财务")["id"]))
    reserved = container.storage.sum_advance_reservations(advance["app_id"])
    if reserved:
        raise RuntimeError("样例占用了主案例申请")
    # 作用：最后写清单，初始化失败时保留现场，不把半成品当作可启动批次。
    manifest = {
        "batch": directory.name, "date": today.isoformat(), "app_id": advance["app_id"],
        "estimated_amount": f"{advance['estimated_amount']:.2f}",
        "history_request_id": request_id, "tickets": tickets,
        "dashboard_samples": samples, "baseline": baseline, "reserved_amount": f"{reserved:.2f}",
    }
    (directory / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
    )
    print(f"\n批次目录：{directory}\n申请：{advance['app_id']}（{advance['estimated_amount']:,.2f} 元）")
    print(f"已模拟付款的历史直报：{request_id}（{tickets[-1]['amount']} 元）；目标单尚未提交。")
    print("提交前基线（出纳，申请占用 0.00 元）：" + json.dumps(baseline, ensure_ascii=False))
    print("从 tickets 目录按顺序上传，并显式选择上面的申请：")
    for ticket in tickets:
        print(f"  {ticket['file']}  {ticket['invoice_no']}  {ticket['amount']} 元")
    print(fr"在仓库根目录启动：.\.venv\Scripts\python.exe -m scripts.seed_demo --serve {directory.name}")


def assistant_tool():
    """仅在 configure_demo 核验后的服务进程取专用密钥，地址固定，不继承通用模型配置。"""
    from app.adapters.llm import LLMClient
    from app.adapters.storage import SqliteStorage
    from app.core.config import DB_PATH
    from app.tools.llm_tool import LlmTool

    key = os.environ.pop("DEEPSEEK_API_KEY", "")
    if not key and sys.platform == "win32":
        # 作用：QA 父进程剥离凭据，只有显式联调服务可读取本机系统变量。
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment") as env:
                key = winreg.QueryValueEx(env, "DEEPSEEK_API_KEY")[0]
        except OSError:
            key = ""
    return LlmTool(LLMClient(storage=SqliteStorage(DB_PATH), api_key=key.strip(),
                             model="deepseek-v4-flash", base_url="https://api.deepseek.com"))


def main() -> None:
    """创建新批次或在新进程启动指定批次，禁止对已有目录重复种入。"""
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--batch", help="新批次名，自动加当天日期前缀")
    action.add_argument("--serve", help="启动已有批次，填写含日期的完整目录名")
    parser.add_argument("--with-accounts", action="store_true", help="建批时交互设置六个演示账号的初始口令")
    parser.add_argument("--with-dashboard", action="store_true", help="同时生成跨月付款对账样例")
    parser.add_argument("--port", type=int, default=8000, help="启动端口，默认 8000")
    parser.add_argument("--assistant-online", action="store_true", help="只为隔离演示服务开启单据助手联调")
    args = parser.parse_args()
    if args.assistant_online and not args.serve:
        parser.error("--assistant-online 仅用于演示服务")
    if (args.with_accounts or args.with_dashboard) and args.batch is None:
        parser.error("--with-accounts 和 --with-dashboard 仅用于新建批次")
    today = date.today()
    name = args.batch if args.batch is not None else args.serve
    # 作用：仅接受单段目录名，防止绝对路径或 .. 将演示数据写入其他目录。
    if not re.fullmatch(r"[\w-]+", name):
        parser.error("批次名只能包含文字、数字、下划线和连字符")
    if args.batch is not None:
        directory = BATCHES / f"{today:%Y%m%d}-{name}"
        try:
            directory.mkdir(parents=True, exist_ok=False)
        except FileExistsError:
            parser.error(f"批次已存在，拒绝覆盖：{directory}")
        seed_batch(directory, today, with_accounts=args.with_accounts, with_dashboard=args.with_dashboard)
    else:
        directory = BATCHES / name
        if not all((directory / file).is_file() for file in ("manifest.json", "flowinvoice.db", "checkpoints.sqlite")):
            parser.error("找不到完整批次，请核对含日期的目录名")
        configure_demo(directory)
        import uvicorn

        from app.main import app
        if args.assistant_online:
            app.state.assistant_tool = assistant_tool()
        uvicorn.run(app, host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    # 作用：直接运行 scripts/seed_demo.py 时也从仓库根加载 app。
    if not __package__:
        sys.path.insert(0, str(ROOT))
    main()
