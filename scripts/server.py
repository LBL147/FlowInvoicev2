"""S15 同源服务。只在首次启动独立演示卷时创建样例，重启不覆盖数据。"""
import json
import os
import re
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path

from scripts.seed_demo import BATCHES, ROOT, configure_demo, seed_batch


def create_app():
    path = Path(os.environ.get("FLOWINVOICE_SECRET_FILE", "/run/secrets/server.json"))
    settings = json.loads(path.read_text(encoding="utf-8-sig"))
    name = os.environ.get("FLOWINVOICE_SERVER_BATCH", "s15-server")
    if not re.fullmatch(r"s15-[A-Za-z0-9-]{1,48}", name):
        raise ValueError("服务器批次必须为独立的 s15- 名称")
    folder = BATCHES / name
    configure_demo(folder)
    if not folder.exists():
        folder.mkdir(parents=True, exist_ok=False)
        seed_batch(folder, date.today(), with_dashboard=True)
    if not all((folder / f).is_file() for f in ("manifest.json", "flowinvoice.db", "checkpoints.sqlite")):
        raise RuntimeError("演示目录不完整，请保留现场并选择新的服务器批次")

    from app.main import app
    from app.adapters.org import load_org_data
    from app.shared.access import PASSWORD_HASHER
    from app.adapters.llm import LLMClient
    from app.tools.llm_tool import LlmTool

    key = settings.get("deepseek_key", "").strip()
    online = os.environ.get("FLOWINVOICE_ASSISTANT_ONLINE", "1") == "1"
    roles = load_org_data()["account_roles"]
    passwords = settings["passwords"]
    if any(not isinstance(passwords.get(uid), str) or not 12 <= len(passwords[uid]) <= 1024 for uid in roles):
        raise RuntimeError("账号初始化配置不完整")
    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application):
        async with original(application):
            db = application.state.container.storage
            if key and online:
                application.state.assistant_tool = LlmTool(LLMClient(
                    storage=db, api_key=key, model=os.environ.get("DEEPSEEK_MODEL", "deepseek-v4-flash"),
                    base_url="https://api.deepseek.com"))
            db.seed_accounts({uid: (PASSWORD_HASHER.hash(passwords[uid]), codes)
                              for uid, codes in roles.items() if not db.get_account(uid)})
            yield

    app.router.lifespan_context = lifespan
    mount_web(app)
    return app


def mount_web(app):
    """部署与离线浏览器验收使用同一健康检查，静态站点必须最后挂载。"""
    from fastapi.staticfiles import StaticFiles

    @app.get("/healthz", include_in_schema=False)
    def health():
        return {"status": "ok"}

    app.mount("/", StaticFiles(directory=os.environ.get("FLOWINVOICE_UI_DIR", ROOT / "web"), html=True))
