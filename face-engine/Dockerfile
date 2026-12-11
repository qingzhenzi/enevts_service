# face-engine：mock 模式仅需 Python 标准库；seeta 模式需要 numpy/opencv 与原生库。
# 原生 SeetaFace6 库/模型不放进镜像：通过只读卷挂载（见 README 第 8 节），
# 这样镜像可复现，模型哈希也能单独审计。
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FACE_ENGINE_PORT=3200

# opencv-python-headless 仍需 libGL/glib；libtennis/OpenMP 需要 libgomp。
# 具体版本以基础镜像的 Debian 仓库为准。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        libstdc++6 \
        libgcc-s1 \
        libssl3 \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir --timeout 120 --retries 5 -r requirements.txt

# 只复制运行所需文件；不把测试、模型、日志带进镜像。
COPY --chown=10001:10001 main.py ./
COPY --chown=10001:10001 face_engine ./face_engine

# 非 root 运行；不创建 home，只读根文件系统也能工作。
USER 10001:10001

EXPOSE 3200

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["python3", "-c", "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('FACE_ENGINE_PORT','3200')+'/healthz', timeout=2).read()"]

STOPSIGNAL SIGTERM

ENTRYPOINT ["python3", "main.py"]
