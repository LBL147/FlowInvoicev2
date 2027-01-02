"""在仓库根目录生成可复核的 Linux 源码部署包，构建产物和私有配置单独保管。"""
import argparse
import hashlib
import subprocess
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


FILES = {
    "LICENSE", "compose.server.yml", "requirements.txt",
    "deploy/configure.py", "deploy/Dockerfile", "deploy/Dockerfile.dockerignore", "deploy/README.md",
    "scripts/server.py", "scripts/seed_demo.py", "scripts/init_admin.py", "scripts/backup.py",
    "frontend/index.html", "frontend/package.json", "frontend/package-lock.json",
    "frontend/tsconfig.json", "frontend/vite.config.ts",
    "app/adapters/org_data.yaml", "app/policy/travel.yaml",
}


def build(destination: Path) -> None:
    """只接受已跟踪的部署源文件，中文条款须齐全，重复打包不能覆盖旧候选。"""
    tracked = subprocess.check_output(["git", "ls-files", "-z"], encoding="utf-8").split("\0")
    paths = {name for name in tracked if name.startswith("app/") and name.endswith(".py")
             or name.startswith("frontend/src/") and name.endswith((".ts", ".tsx", ".css", ".svg"))}
    clauses = {name for name in tracked if name.startswith("app/policy/clauses/") and name.endswith(".md")}
    if not FILES.issubset(tracked) or len(clauses) != 5:
        raise ValueError("部署文件或政策不完整")
    with ZipFile(destination, "x") as bundle:
        for name in sorted(paths | FILES | clauses):
            path = Path(name)
            if path.resolve() != Path.cwd() / name:
                raise ValueError("拒绝打包链接")
            # 作用：固定时间戳和模式位，同一份源码可以重算摘要。
            bundle.writestr(ZipInfo(name), path.read_bytes(), compress_type=ZIP_DEFLATED)
    with destination.open("rb") as stream:
        print(hashlib.file_digest(stream, "sha256").hexdigest(), destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    build(parser.parse_args().destination)
