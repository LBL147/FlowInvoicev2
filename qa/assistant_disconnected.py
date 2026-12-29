"""S10 浏览器断网复问。仅阻断本进程助手的异步 HTTP 传输，不读系统密钥，不改变主机网络。"""
import os
import secrets
from unittest.mock import patch

import httpx

from scripts.seed_demo import main


async def disconnected(*args, **kwargs):
    """在传输层注入连接错误，保留真实会话、业务服务及代理。"""
    raise httpx.ConnectError("offline")


if __name__ == "__main__":
    import sys

    sys.argv.append("--assistant-online")
    os.environ["DEEPSEEK_API_KEY"] = secrets.token_hex(16)
    with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", disconnected):
        main()
