FROM node:24-bookworm-slim AS ui
WORKDIR /ui
COPY frontend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm
ENV PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHON_DOTENV_DISABLED=1 PADDLE_PDX_MODEL_SOURCE=bos
WORKDIR /srv/flow
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 tzdata ca-certificates \
    && useradd -m -u 10001 flow && install -d -o flow -g flow .flowinvoice /home/flow/.paddlex
COPY requirements.txt ./
# 服务端用 BM25，省去向量训练依赖。保留 PDF、图片识别和后台任务的导入依赖。
RUN grep -vE '^(sentence-transformers|pytest)' requirements.txt > server-requirements.txt \
    && python -m pip install --no-cache-dir -r server-requirements.txt && python -m pip check
COPY app/ app/
# 部分 Linux 解压工具会把 UTF-8 文件名当成旧编码，导致政策引用乱码。
RUN for name in 业务招待费 差旅演示补充条款 差旅费 票据管理 通用报销原则; do \
        test -s "app/policy/clauses/$name.md" || { echo "政策文件缺失或文件名乱码，请按 UTF-8 重新解压：$name.md" >&2; exit 1; }; \
    done
COPY scripts/server.py scripts/seed_demo.py scripts/init_admin.py scripts/backup.py scripts/
COPY --from=ui /ui/dist/ web/
USER flow
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "scripts.server:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
