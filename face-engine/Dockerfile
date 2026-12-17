# face-engine：mock 模式仅需 Python 标准库；seeta 模式需要 numpy/opencv 与原生库。
# SeetaFace6 原生库/模型随镜像打包进 /opt/seeta（构建上下文 face-engine/seeta-assets/），
# 目标机只需 docker load 镜像即可运行，不再单独挂载/准备资产。用前复核 README 第 8 节的授权与哈希。
#
# 代码保护：face_engine 使用 Nuitka 编译成原生二进制；运行时镜像不携带 .py 源码。
# numpy/opencv 保留在运行环境中，避免把大型第三方包一起编译，兼顾构建速度与运行性能。
FROM python:3.12-slim AS build

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        gcc \
        g++ \
        make \
        python3-dev \
        patchelf \
        ccache \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir --timeout 120 --retries 5 -r requirements.txt nuitka

COPY face_engine ./face_engine
COPY main.py ./main.py
RUN python3 -m nuitka \
        --assume-yes-for-downloads \
        --include-package=face_engine \
        --nofollow-import-to=numpy \
        --nofollow-import-to=cv2 \
        --output-filename=face-engine.bin \
        --output-dir=dist \
        main.py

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

# 第三方依赖只安装运行期包，不包含 Nuitka/编译工具。
COPY requirements.txt ./
RUN pip install --no-cache-dir --timeout 120 --retries 5 -r requirements.txt

# 只复制 Nuitka 编译后的二进制，不复制 Python 源码。
COPY --from=build /app/dist/face-engine.bin ./face-engine.bin
RUN chmod 755 /app/face-engine.bin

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

ENTRYPOINT ["./face-engine.bin"]
