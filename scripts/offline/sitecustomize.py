"""仅供离线启动脚本使用，Windows spawn 同样在导入应用之前限制出站连接。"""
import sys

blocked_requests = 0


def restrict_network(event, args):
    global blocked_requests
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto"}:
        address = args[1] if event in {"socket.connect", "socket.sendto"} else args[0]
        host = address[0] if isinstance(address, tuple) else address
        if host not in (None, "127.0.0.1", "::1", "localhost"):
            # 作用：只计次数，业务捕获网络异常并降级时仍能发现外发尝试。
            blocked_requests += 1
            raise PermissionError("S14 仅允许本机回环")


sys.addaudithook(restrict_network)
