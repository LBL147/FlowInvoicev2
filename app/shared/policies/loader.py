# app/shared/policies/loader.py —— 政策规则加载
# 业务：一个业务一个 YAML；配置驱动，改制度不改代码（docs/AGENTS.md §9）
import json
from pathlib import Path
from time import time

import yaml


class PolicyLoader:
    """按业务方向加载政策规则"""

    def __init__(self, policy_dir: Path, storage):
        # 作用：指定政策 YAML 目录（见 core/config.POLICY_DIR）
        self._policy_dir = policy_dir
        self._storage = storage
        # 业务：仅首次启用时导入 YAML。重启、重新部署和 worker 初始化不能覆盖已生效版本。
        with storage.user_transaction(write=True) as tx:
            self.initial_version = tx.initial_version()
            if self.initial_version is None:
                initial = self._yaml("travel")
                tx.append_policy(1, initial, int(time()), "system")
                self.initial_version = initial["policy_version"]
        self._versions = {}

    def load(self, direction: str, version: str | None = None) -> dict:
        """只有不可变版本能复用，受理新单必须读取库中最新发布。"""
        if direction != "travel":
            return self._yaml(direction)
        if version in self._versions:
            return self._versions[version]
        with self._storage.user_transaction() as tx:
            row = tx.travel_version(version)
        if row is None:
            raise FileNotFoundError("未找到指定制度版本")
        return self._versions.setdefault(row["version"], json.loads(row["policy"]))

    def _yaml(self, direction: str) -> dict:
        # 业务：差旅读 travel.yaml，采购读 procurement.yaml……规则外置
        path = self._policy_dir / f"{direction}.yaml"
        if not path.exists():
            raise FileNotFoundError(f"未找到政策规则: {path}")
        with open(path, encoding="utf-8") as f:
            return yaml.safe_load(f) or {}
