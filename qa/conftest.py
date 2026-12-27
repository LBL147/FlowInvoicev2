"""先隔离 pytest 主进程，再收集可能间接导入配置的测试模块。"""
from datetime import date
from uuid import uuid4

import pytest

from scripts.seed_demo import BATCHES, configure_demo

# 作用：spawn 继承离线环境，各子进程仍须在导入应用之前自行选批并校验路径。
_BATCH = BATCHES / f"{date.today():%Y%m%d}-qa-api-{uuid4().hex[:10]}"
_BATCH.mkdir(parents=True, exist_ok=False)
configure_demo(_BATCH)


@pytest.fixture(scope="session")
def api_batch():
    """为主进程的真实 API 测试提供唯一、已检查的空批次。"""
    return _BATCH
