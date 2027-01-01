"""Linux OCR 浏览器专用隔离服务。仅监听回环，临时口令从匿名管道读取。"""
import re
import sys
from datetime import date
from threading import Thread

from scripts.seed_demo import BATCHES, configure_demo, seed_batch


def main():
    """只允许本脚本新建的随机批次和同批重启，stdin 关闭时停服。"""
    import uvicorn
    from scripts.server import mount_web

    batch, port, action = sys.argv[1:4]
    assert re.fullmatch(r"s16-ocr-[0-9a-f]{12}", batch) and action in ("seed", "restart")
    folder = BATCHES / batch
    if action == "seed":
        folder.mkdir(parents=True)
        seed_batch(folder, date.today(), with_accounts=True)
        from app.adapters.storage import SqliteStorage
        from app.shared.access import AccessService
        assert AccessService(SqliteStorage(folder / "flowinvoice.db")).initialize_admin(input()) == "created"
    else:
        assert (folder / "manifest.json").is_file()
        configure_demo(folder)

    from app.main import app
    mount_web(app)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=int(port), access_log=False))

    def shutdown():
        """让浏览器在同一批次重启服务，不操作其他进程。"""
        sys.stdin.readline()
        server.should_exit = True

    Thread(target=shutdown, daemon=True).start()
    if action == "seed" and "--joint" in sys.argv:
        from qa.joint_checks import run_monitored
        run_monitored(server, folder, port)
    else:
        server.run()


if __name__ == "__main__":
    main()
