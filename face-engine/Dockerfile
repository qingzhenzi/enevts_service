# face-engine：mock 模式仅需 Python 标准库；seeta 模式需要 numpy/opencv 与原生库。
# SeetaFace6 原生库/模型随镜像打包进 /opt/seeta（构建上下文 face-engine/seeta-assets/），
# 目标机只需 docker load 镜像即可运行，不再单独挂载/准备资产。用前复核 README 第 8 节的授权与哈希。
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FACE_ENGINE_PORT=3200 \
    FACE_ENGINE_SEETA_LIB_DIR=/opt/seeta/lib \
    FACE_ENGINE_SEETA_MODEL_DIR=/opt/seeta/models \
    FACE_ENGINE_SEETA_RUNTIME_DIR=/tmp/seeta-runtime \
    LD_LIBRARY_PATH=/opt/seeta/lib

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

# 只复制运行所需文件；不把测试、日志带进镜像。
COPY --chown=10001:10001 main.py ./
COPY --chown=10001:10001 face_engine ./face_engine

# SeetaFace6 库/模型（约 197MB）：构建上下文缺 seeta-assets/ 时这里直接失败，
# 按 face-engine/README.md 第 8 节准备资产（本机缓存 ~/.cache/enevts/seeta 可整目录拷入）。
COPY seeta-assets/lib /opt/seeta/lib
COPY seeta-assets/models /opt/seeta/models
RUN test -f /opt/seeta/lib/libtennis_haswell.so \
    && test -f /opt/seeta/lib/libFaceAPI.so \
    && test -f /opt/seeta/models/face_recognizer.csta \
    || (echo "seeta-assets 不完整：请按 face-engine/README.md 第 8 节准备 lib/ 与 models/" && exit 1)

# 非 root 运行；不创建 home，只读根文件系统也能工作。
USER 10001:10001

EXPOSE 3200

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["python3", "-c", "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('FACE_ENGINE_PORT','3200')+'/healthz', timeout=2).read()"]

STOPSIGNAL SIGTERM

ENTRYPOINT ["python3", "main.py"]
