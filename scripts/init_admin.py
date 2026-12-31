"""在明确指定的本地业务库中初始化首位管理员，不加载应用配置。"""
import argparse
import sqlite3
import warnings
from contextlib import closing
from getpass import GetPassWarning, getpass
from pathlib import Path

from app.adapters.storage import SqliteStorage
from app.shared.access import ADMIN_ID, AccessService


def main() -> None:
    """只接收现有数据库路径，拒绝把口令放进参数或在终端回显。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=Path, help="已初始化的 FlowInvoice SQLite 业务库路径")
    path = parser.parse_args().db.resolve()
    # 作用：先只读确认目标，防止路径误填时新建库或改动检查点库。
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
            conn.execute("SELECT employee_id, login_name FROM auth_accounts LIMIT 0")
            if not conn.execute("SELECT 1 FROM employees LIMIT 1").fetchone():
                parser.error("请先初始化组织目录")
    except sqlite3.Error:
        parser.error("请指定已有的 FlowInvoice 业务库")

    with warnings.catch_warnings():
        warnings.simplefilter("error", GetPassWarning)
        try:
            password = getpass(f"设置管理员 {ADMIN_ID} 的初始口令（至少 12 个字符，不回显）：")
        except (GetPassWarning, EOFError):
            parser.error("请在支持隐藏输入的终端中运行")
    try:
        result = AccessService(SqliteStorage(path)).initialize_admin(password)
    except ValueError as exc:
        parser.error(str(exc))
    if result == "denied":
        parser.error("工号、登录名或管理员已存在，未修改任何账号或授权")
    print(f"管理员 {ADMIN_ID} 已创建" if result == "created" else "管理员已存在，原口令和权限保持不变")


if __name__ == "__main__":
    main()
