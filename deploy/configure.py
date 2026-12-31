"""生成服务器专用密钥文件。仅首次写入，禁止打印或覆盖已有凭据。"""
import json
import os
import secrets
from getpass import getpass
from pathlib import Path

root = Path(__file__).resolve().parents[1]
folder = root / ".flowinvoice" / "server-secrets"
folder.mkdir(mode=0o700, exist_ok=True, parents=True)
if os.name == "posix":
    folder.chmod(0o700)
dest = folder / "server.json"
if dest.exists():
    raise SystemExit("已有配置，未覆盖。")
key = os.environ.get("DEEPSEEK_API_KEY", "").strip() or getpass("DeepSeek API Key (留空仅离线): ").strip()
config = {"deepseek_key": key, "passwords": {
    uid: secrets.token_urlsafe(18) for uid in ("1001", "1002", "2001", "2003", "3001", "4001")}}
with dest.open("x", encoding="utf8") as out:
    json.dump(config, out, indent=2)
# Linux 宿主机仅所有者可进入目录，单文件以只读方式挂给无特权容器。
if os.name == "posix":
    dest.chmod(0o444)
print("已生成私有配置，6 个独立账号，在线密钥已设置" if key else "已生成离线配置")
