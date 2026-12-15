# face-engine：SeetaFace6 sidecar（真实引擎）

> 状态：**真实 SeetaFace6 已接入并验证**；`FACE_ENGINE_PROVIDER=seeta` 走
> `libFaceAPI.so + ResNet50-1024`，不是 mock。
> mock 只保留给单元测试/协议联调；库、模型、初始化或推理失败都会明确报错，
> **绝不静默回退 mock**。

本目录只负责人脸分析：检测、5 点对齐、质量、RGB 静默活体、特征提取。
它**不比对、不存模板、不接触身份字段、不落盘、不记录图像**。

已验证环境（2026-12）：

- x86_64 Linux，glibc 2.44；Python 3.14.6；numpy 2.5.5；opencv-python-headless 5.1.0.95；
- 预编译库：`libFaceAPI.so` + `libSeeta*600/610.so` + `libtennis_haswell.so`；
- 模型：`face_detector.csta`、`face_recognizer.csta`（ResNet50-1024）、
  `fas_first.csta`、`fas_second.csta`、`face_landmarker_pts5.csta`；
- Docker：`python:3.12-slim`（Debian trixie，glibc 2.41）挂载同一套库/模型，实测可用。

---

## 1. 目录

```text
face-engine/
├── main.py                     # 入口：--check / --version / 启动
├── requirements.txt            # numpy、opencv-python-headless（mock 模式不需要）
├── face_engine/
│   ├── config.py               # 环境变量、2MB/并发/超时校验
│   ├── errors.py               # HTTP 错误与 Seeta 不可用错误
│   ├── log.py                  # JSON 日志；敏感字段名直接丢弃
│   ├── metrics.py              # /healthz 用的最小计数
│   ├── pool.py                 # 固定 worker 池 + 有界队列 + 超时
│   ├── mock_engine.py          # 确定性 mock（仅测试）
│   ├── seeta_engine.py         # 真实 SeetaFace6 ctypes 适配层
│   ├── engine_factory.py       # mock/seeta 切换
│   └── server.py               # HTTP 路由、鉴权、body 限制、健康检查
├── tests/
│   ├── test_engine.py          # mock/协议/并发测试
│   ├── test_seeta_real.py      # 真实库+模型+图片集成测试（缺资产则 skip）
│   └── selftest.py             # 固定 127.0.0.1:3299 的 mock 端到端自测
├── Dockerfile
├── compose.example.yaml
└── README.md
```

---

## 2. 快速运行

### 2.1 mock（只用于单测/联调）

```bash
cd face-engine
FACE_ENGINE_PROVIDER=mock \
FACE_ENGINE_HOST=127.0.0.1 \
FACE_ENGINE_PORT=3299 \
FACE_ENGINE_TOKEN=dev-token-please-change \
python3 main.py

curl -fsS http://127.0.0.1:3299/healthz | python3 -m json.tool
```

### 2.2 真实 SeetaFace6（本机已验证）

先准备库/模型（见第 8 节），然后：

```bash
cd face-engine
FACE_ENGINE_PROVIDER=seeta \
FACE_ENGINE_HOST=127.0.0.1 \
FACE_ENGINE_PORT=3299 \
FACE_ENGINE_TOKEN='replace-with-long-random-token' \
FACE_ENGINE_SEETA_LIB_DIR=/tmp/seeta-py/seetaface/lib/ubuntu \
FACE_ENGINE_SEETA_MODEL_DIR=/tmp/seeta-py/seetaface/model \
FACE_ENGINE_VERSION=6.1.0 \
FACE_ENGINE_WORKERS=1 \
FACE_ENGINE_TIMEOUT_MS=5000 \
python3 main.py
```

只检查配置/库/模型/InitEngine，不监听端口：

```bash
FACE_ENGINE_PROVIDER=seeta \
FACE_ENGINE_SEETA_LIB_DIR=/tmp/seeta-py/seetaface/lib/ubuntu \
FACE_ENGINE_SEETA_MODEL_DIR=/tmp/seeta-py/seetaface/model \
FACE_ENGINE_VERSION=6.1.0 \
python3 main.py --check
# 成功输出：
# {"check": "ok", "provider": "seeta", "model": "seetaface6-resnet50-1024",
#  "modelFamily": "seetaface6", "engineVersion": "6.1.0", "dim": 1024, "ready": true}
```

### 2.3 用 curl 调 `/v1/analyze`

图片必须 base64；下面用 Python 生成 body 并通过管道交给 curl，避免把 base64
打印到终端/日志：

```bash
python3 - <<'PY' | curl -sS -X POST http://127.0.0.1:3299/v1/analyze \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer replace-with-long-random-token' \
  --data-binary @- | python3 -m json.tool
import base64, json, sys
image = open('/tmp/seeta-py/asserts/1.jpg', 'rb').read()
mime = 'image/png' if image.startswith(b'\x89PNG\r\n\x1a\n') else 'image/jpeg'
sys.stdout.write(json.dumps({
    "image": base64.b64encode(image).decode(),
    "mime": mime,
    "purpose": "verify",
    "want": ["embedding", "liveness", "quality", "landmarks"],
}))
PY
```

---

## 3. HTTP 契约

契约来源：`docs/face-platform-design.md` 6.3。实现保持向后兼容：
旧 face-service 只发 `{image,mime,purpose}`、只读 `embedding/liveness/model/dim`，也能工作。

### 3.1 `GET /healthz`

无需 token（只建议通过 loopback/内网访问）。返回 200，`status=ok`；未就绪返回 503。

真实 Seeta 示例：

```json
{
  "status": "ok",
  "service": "face-engine",
  "version": "0.2.0",
  "provider": "seeta",
  "mock": false,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "engineVersion": "6.1.0",
  "dim": 1024,
  "ready": true,
  "workers": 1,
  "queueSize": 2,
  "queueDepth": 0,
  "active": 0,
  "capacity": 3,
  "limits": { "maxBodyBytes": 2097152, "timeoutMs": 5000 }
}
```

### 3.2 `POST /v1/analyze`

```http
POST /v1/analyze
Authorization: Bearer {FACE_ENGINE_TOKEN}
Content-Type: application/json

{
  "image": "<base64，不含 data URL 前缀>",
  "mime": "image/jpeg",
  "purpose": "enroll | verify | identify",
  "want": ["embedding", "liveness", "quality", "landmarks"]
}
```

- `image` 必须是标准 base64，不能带 `data:image/...;base64,` 前缀；
- `mime` 只支持 `image/jpeg`、`image/png`、`image/webp`（`image/jpg` 归一化为 jpeg）；
- 引擎会校验图片魔数与 `mime` 一致；
- `purpose` 只允许 `enroll/verify/identify`；
- `want` 可省略或传空数组，表示全部字段；未知字段返回 400；
- **body ≤2MB**（硬上限，`FACE_ENGINE_MAX_BODY_BYTES` 只能调低）。

真实响应（`1.jpg`，PNG 552×348，已省略 1024 维向量的中间部分）：

```json
{
  "embedding": [0.006235, 0.023498, 0.003958, 0.010899, 0.072689, "... 共 1024 维"],
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "engineVersion": "6.1.0",
  "liveness": { "passed": true, "real": 1.0, "spoof": 0.0, "fuzzy": 0.0, "score": 1.0 },
  "quality": {
    "passed": true,
    "score": 0.552,
    "blur": 0.3032,
    "yaw": null,
    "pitch": null,
    "roll": null,
    "size": 117
  },
  "bbox": [205, 38, 117, 158],
  "landmarks5": [[238.1, 111.7], [283.7, 93.5], [270.4, 129.4], [258.5, 156.5], [302.1, 138.4]],
  "elapsedMs": 179
}
```

真实攻击样本（`crop2.jpg`，Predict 返回 1）：

```json
{
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "engineVersion": "6.1.0",
  "liveness": { "passed": false, "real": 0.0, "spoof": 1.0, "fuzzy": 0.0, "score": 0.0 },
  "quality": { "passed": true, "score": 0.7277, "blur": 0.5446, "yaw": null, "pitch": null, "roll": null, "size": 215 },
  "bbox": [22, 9, 215, 239],
  "landmarks5": [[84.2, 69.8], [184.1, 70.0], [129.9, 144.3], [86.9, 167.8], [179.0, 170.5]],
  "elapsedMs": 69
}
```

语义（真实引擎）：

- `liveness.passed` 直接来自 SeetaFace6 `Predict`：`0=真脸`、`1=攻击`、`2=无法判断`；
  `real/spoof/fuzzy` 是**类别映射**（1.0/0.0），不是模型概率；
- `liveness.fuzzy` 高（`Predict=2`）→ 让用户重试，不要直接判攻击；
- `quality` 用真实可得信息：人脸短边像素 + 人脸区域 OpenCV Laplacian 方差；
  **没有启用姿态模型，`yaw/pitch/roll` 固定为 `null`，不伪造角度**；
- `quality.passed=false` 时由 face-service 决定是否让用户重试；
- `elapsedMs` 是引擎分析耗时（含解码/检测/活体/质量/特征提取）；
- 引擎只返回分析结果，不返回“是否开门”。

错误响应：

```json
{ "error": "engine_timeout", "message": "人脸引擎分析超时", "requestId": "..." }
```

| 状态 | 典型 code | 场景 |
| --- | --- | --- |
| 400 | `bad_request` | JSON/字段/base64/mime/图片魔数不合法 |
| 401 | `unauthorized` | 缺少或错误的 Bearer token |
| 404 | `not_found` | 未知路径 |
| 405 | `method_not_allowed` | 方法不对，带 `Allow` |
| 411 | `length_required` | 缺少 `Content-Length` 或使用 chunked |
| 413 | `payload_too_large` | body/图片超过 2MB，或解码像素过大 |
| 415 | `unsupported_media_type` | Content-Type / mime 不支持 |
| 422 | `no_face` | 未检测到人脸/关键点失败（可重试采集） |
| 500 | `engine_failure` | 原生推理失败（不暴露细节） |
| 503 | `engine_overloaded` | 队列满；带 `Retry-After: 1` |
| 503 | `engine_timeout` | 分析超时；带 `Retry-After: 1` |
| 503 | `engine_unavailable` | 引擎已关闭/未就绪 |

每个响应都带 `X-Request-Id`，并显式 `Connection: close`；sidecar 峰值 <1 QPS，
关闭连接可避免半开连接/慢速请求长期占住连接槽。

---

## 4. 真实 SeetaFace6 实现要点

`face_engine/seeta_engine.py` 自己定义 C 结构/函数签名，通过 ctypes 调
`libFaceAPI.so`，**不依赖外部 seetaface pip 包**：

| C 符号 | 用途 |
| --- | --- |
| `InitEngine(mask)` | 初始化检测/识别/活体/5 点，mask=1|4|8|16=29 |
| `Detect` | 检测所有人脸，取面积最大的一个 |
| `mark5` | 5 点关键点 |
| `Predict` | RGB 静默活体：0 真 / 1 假 / 2 无法判断 |
| `Extract` | ResNet50 1024 维特征 |

启动顺序：

1. 校验库/模型/CPU（x86_64 + AVX2），缺失/不匹配直接失败；
2. 按依赖关系 `RTLD_GLOBAL` 预加载 `libtennis_haswell.so`、`libtennis.so`、
   `libSeeta*.so`，最后加载 `libFaceAPI.so`；无论 `LD_LIBRARY_PATH` 是否设置都能工作；
3. 创建 runtime 目录，建立 `seetaface/model`（libFaceAPI 实际读取路径）和
   `model` 两个 symlink 指向真实模型目录；
4. **只 chdir 一次** 到 runtime 目录（创建线程池之前），之后所有线程不再 chdir；
   所有配置路径都是绝对路径；
5. `InitEngine` 成功后才启动 HTTP worker 池；失败则进程退出，不回退 mock。

运行时：

- `AnalysisPool` 可能多线程调用同一个引擎；适配层用一把 `RLock` 串行化
  Detect/mark5/Predict/Extract（3 门足够；避免 Seeta 全局对象并发崩溃）；
- 图像解码（OpenCV）在锁外完成，质量评估在锁外完成；
- 每次请求只选最大人脸；未检测到人脸返回 422；
- 特征输出做 L2 归一化并保留 6 位小数；face-service 会再次归一化；
- `close()` 恢复原 cwd 并清理自动创建的 runtime 目录。

---

## 5. 模型档位：ResNet50-1024

- 服务端**唯一**档位：`face_recognizer.csta`（ResNet50，1024 维）；
- 不使用 MobileFaceNet-512；边缘 512 维模型属于 Phase 3，必须用独立
  `modelFamily`，不能和服务端 1024 模板混库；
- `face_templates.model + dim` 必须与引擎返回一致；不一致时 face-service 应返回
  `503 engine_model_mismatch` 并告警，不能静默 `no_match`；
- 换模型族 = 重新登记（不存原图，无法自动迁移）。

---

## 6. 并发、超时、降级

- 固定 worker 池，默认 `workers = 可用 CPU 数 - 1`；可用 `FACE_ENGINE_WORKERS` 覆盖；
  真实 Seeta 建议从 `1–2` 开始，确认单次耗时后再加；
- 有界队列默认 `2 × workers`；队列满立即返回 `503 engine_overloaded` + `Retry-After`；
- 单请求超时默认 1500ms（`FACE_ENGINE_TIMEOUT_MS`）；真实引擎冷启动/首包可能超过，
  建议本地设为 3000–5000ms，face-service 侧再略大；
- Python 线程无法安全强杀：超时后 worker 可能仍把当前任务跑完，但调用方已收到 503，
  且该任务结束前不会释放新的队列槽位；
- **不做“引擎失败自动换模型/换 mock”**；门禁宁可拒绝，不可误开；
- face-service 收到 5xx/超时应返回 503，让终端走卡/PIN，而不是自动开门。

---

## 7. 安全约束

- 默认只监听 `127.0.0.1`；`FACE_ENGINE_HOST` 不是 loopback 时**必须**设置
  `FACE_ENGINE_TOKEN`，否则拒绝启动；
- `/v1/analyze` 使用 `Authorization: Bearer`，常量时间比较；
- body 硬上限 2MB，`Content-Length` 必须在读取前校验；拒绝 chunked；
- 无数据库、无持久化、不写模型目录、不落盘图像；
- 日志只记录请求方法/路径/状态/耗时/requestId/模型/purpose/活体与质量是否通过；
  **不记录图像、base64、embedding、模板、token、Authorization、完整票据**；
- runtime symlink 目录只含模型链接，不包含/复制模型文件；
- 容器示例使用非 root、只读根文件系统、`cap_drop: ALL`、仅映射到宿主机 loopback；
- 引擎本身不终止 TLS。生产应把它放在 loopback / 独立 Docker 网络后面，只允许内网访问。

---

## 8. 真实库/模型准备

### 8.1 本机已准备的资产

| 内容 | 路径 |
| --- | --- |
| 预编译 Ubuntu x86_64 库 | `/tmp/seeta-py/seetaface/lib/ubuntu` |
| 官方 `.csta` 模型 | `/tmp/seeta-py/seetaface/model` |
| 测试图 | `/tmp/seeta-py/asserts/{1.jpg,crop1.jpg,crop2.jpg,2.jpg}` |

模型来自 NuGet ViewFaceCore 6.0.7 分发包；库为预编译 SeetaFace6 x86_64。
**商用/再分发前必须复核 SeetaFace6 代码 LICENSE（官方开放版 BSD-2）与模型文件授权**。

资产已随镜像打包：`seeta-assets/{lib,models}`（约 197MB，`.gitignore` 排除、不进 git）会在构建时
COPY 到镜像 `/opt/seeta`，目标机 `docker load` 后直接可跑，无需单独挂载；
重新构建镜像前需在本机备齐该目录（本机缓存 `~/.cache/enevts/seeta` 可整目录拷入），缺失时构建直接失败。

参考哈希（`sha256sum`，请与交付物固定清单比对）：

```text
40f9c141e3bb0768d5afc1ae085f601f8ecb7cdcfb9691e48000a0468a076356  libFaceAPI.so
ad3d70cdefad2732caa5171968fce07ed1443be2d76e15450b91ca8e662c9d41  libtennis_haswell.so
2078cf91773f7d1e393def046cac5b628351d2dfee4c66e530dfaf978d89aa58  libSeetaFaceDetector600.so
7605c5af5a146cfbb0462e530b7072add6a6dda2ead5f4ce2a8c6a92d48411ca  libSeetaFaceLandmarker600.so
a45dbbe7066d45a33ee756fab35abee452da5c3b5afe34ee0754b3bd345dc92d  libSeetaFaceRecognizer610.so
3dd6e2ca1c77adf6c3fa0a5db3dbfa05dc5de70a7563306b062ec69d11d496a8  libSeetaFaceAntiSpoofingX600.so
7c83e0770d64a12b164d51e33c96619f54b7ab36a77f2b4cfa1bf16a1235b2d4  libSeetaAuthorize.so
b57171c55f76f343f6f579e1ea1e165d1d4fc0321b7395f6abde155d18fe0082  face_detector.csta
3458dd3c52ae85c4132bcfdd864c86c3b5ba5bd2337a0d8dcb7cb25aa4bff5ac  face_landmarker_pts5.csta
3cefce29d2ceb6fd95153d67c11f24ce08746e1877478bacaa5ae5d333a0a670  face_recognizer.csta
57390540d712ab4a53145c16189f4a2bd3894d37414f782a523ddd2678cb09f7  fas_first.csta
f14e946137fabdbe1a1122f3814f905a473c8760d7475efeb5ba82170f41a4c1  fas_second.csta
d3ee6f42455650f4aee8858c916b7475edad077b9efccc7baec747676e5ca641  quality_lbn.csta
```

### 8.2 目录布局与环境变量

```text
/opt/seeta/
├── lib/
│   ├── libFaceAPI.so
│   ├── libtennis_haswell.so
│   ├── libtennis.so
│   ├── libSeetaAuthorize.so
│   ├── libSeetaFaceDetector600.so
│   ├── libSeetaFaceLandmarker600.so
│   ├── libSeetaFaceRecognizer610.so
│   ├── libSeetaFaceAntiSpoofingX600.so
│   └── ...（libFaceAPI 依赖的其他 libSeeta*）
└── models/
    ├── face_detector.csta
    ├── face_landmarker_pts5.csta
    ├── face_recognizer.csta
    ├── fas_first.csta
    ├── fas_second.csta
    └── quality_lbn.csta（可选，当前质量用 OpenCV，不加载）
```

```env
FACE_ENGINE_PROVIDER=seeta
FACE_ENGINE_SEETA_LIB_DIR=/opt/seeta/lib
FACE_ENGINE_SEETA_MODEL_DIR=/opt/seeta/models
# 可选：默认在 /tmp 下自动创建；只读容器请用 tmpfs 并显式指定
FACE_ENGINE_SEETA_RUNTIME_DIR=/tmp/seeta-runtime
FACE_ENGINE_MODEL=seetaface6-resnet50-1024
FACE_ENGINE_MODEL_FAMILY=seetaface6
FACE_ENGINE_VERSION=6.1.0
FACE_ENGINE_DIM=1024
# 可选；适配层会按绝对路径预加载，不依赖它
LD_LIBRARY_PATH=/opt/seeta/lib
```

### 8.3 从源码构建（参考）

```bash
# 以官方 README 为准；这里只是常见流程，务必固定 commit/tag 和模型哈希。
git clone --recursive https://github.com/seetafaceengine/SeetaFace6.git
cd SeetaFace6
mkdir -p build && cd build
cmake .. -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PWD/install"
cmake --build . -j"$(nproc)"
cmake --install .
```

注意事项：

- 预编译库的 `RPATH` 是作者机器的路径，不可依赖；适配层用绝对路径预加载；
- `libFaceAPI.so` 实际读取 `seetaface/model/*.csta`，不是 cwd 下直接 `model/`；
  适配层已用 runtime symlink 处理，换库版本时先用 `strings libFaceAPI.so | grep csta` 确认；
- `libtennis_haswell.so` 需要 AVX2；无 AVX2 时适配层启动即报错，需换/重编对应 CPU 版本；
- 库符号最高依赖 `GLIBC_2.14`；实际还依赖 libstdc++/libgomp，Dockerfile 已安装；
- 模型/二进制的固定哈希、SBOM、离线构建仍是 TODO，生产交付必须补齐。

---

## 9. Docker / Compose

### 9.1 直接构建运行

```bash
cd face-engine
docker buildx build --platform linux/amd64 -t enevts-face-engine:0.2.1 .

# 库/模型已打包进镜像 /opt/seeta，无需 -v 挂载宿主机目录
docker run --rm --name face-engine \
  -p 127.0.0.1:3200:3200 \
  -e FACE_ENGINE_PROVIDER=seeta \
  -e FACE_ENGINE_HOST=0.0.0.0 \
  -e FACE_ENGINE_PORT=3200 \
  -e FACE_ENGINE_TOKEN='replace-with-long-random-token' \
  -e FACE_ENGINE_SEETA_LIB_DIR=/opt/seeta/lib \
  -e FACE_ENGINE_SEETA_MODEL_DIR=/opt/seeta/models \
  -e FACE_ENGINE_SEETA_RUNTIME_DIR=/tmp/seeta-runtime \
  -e FACE_ENGINE_VERSION=6.1.0 \
  enevts-face-engine:0.2.1
```

> 容器内必须监听 `0.0.0.0` 才能被端口映射访问；此时 token 是强制项。
> 宿主机只映射到 `127.0.0.1:3200`，不要映射到 `0.0.0.0`。
> Seeta 库/模型随镜像打包（构建前需备齐 `seeta-assets/`，见 8.1 节）。

### 9.2 Compose 示例

```bash
cd face-engine
FACE_ENGINE_TOKEN='replace-with-long-random-token' \
  docker compose -f compose.example.yaml up -d --build
curl -fsS http://127.0.0.1:3200/healthz | python3 -m json.tool
```

`compose.example.yaml` 已包含：

- `read_only: true`、`tmpfs`、`cap_drop: ALL`、`no-new-privileges`；
- 健康检查直接请求容器内 `/healthz`；
- 端口只绑定宿主机 `127.0.0.1:3200`；
- Seeta 库/模型已打包进镜像 `/opt/seeta`，`FACE_ENGINE_SEETA_*` 环境变量已指向该路径。

### 9.2.1 真实引擎专用编排（无 mock 回退）

`compose.seeta.yaml` 给真实部署用：`FACE_ENGINE_PROVIDER` 写死为 `seeta`，不提供 mock 选项；库/模型缺失时引擎直接启动失败。

```bash
cd face-engine
FACE_ENGINE_TOKEN='<至少16位随机串>' \
  docker compose -f compose.seeta.yaml up -d --build
curl -fsS http://127.0.0.1:3200/healthz | python3 -m json.tool
# 期望："provider": "seeta"、"mock": false、"dim": 1024、ready: true
```

本机实测：资产缓存于 `~/.cache/enevts/seeta`（`lib/` 33M + `models/` 164M），构建时拷入 `seeta-assets/` 打包进镜像；真实推理 `elapsedMs≈131`，`liveness.real=1.0`。上线检查直接看 `/healthz` 的 `mock` 字段，必须为 `false`。

### 9.3 本机 Docker 实测

用打包镜像 `enevts-face-engine:0.2.1`（不挂载任何宿主机目录）运行：

```json
{"status":"ok","provider":"seeta","mock":false,"modelFamily":"seetaface6","dim":1024,"ready":true}
{"dim":1024,"model":"seetaface6-resnet50-1024","modelFamily":"seetaface6",
 "liveness":{"passed":true,"real":1.0,"spoof":0.0,"fuzzy":0.0,"score":1.0},
 "quality":{"passed":true,"score":0.552,"blur":0.3032,"yaw":null,"pitch":null,"roll":null,"size":117},
 "bbox":[205,38,117,158],"elapsedMs":194,"embeddingLen":1024}
```

---

## 10. 与 face-service 对接

face-service 侧：

```env
FACE_PROVIDER=http
FACE_ENGINE_URL=http://127.0.0.1:3200
FACE_ENGINE_TOKEN=与 engine 相同的 token
FACE_ENGINE_TIMEOUT_MS=5000   # 建议略大于 engine 的超时，避免客户端先断
```

- 现有 `face-service/src/provider.ts` 发送 `{image,mime,purpose}`，本引擎兼容；
  返回的 `quality/modelFamily/engineVersion` 是超集，后续 face-service 可直接读取；
- face-service 应把 engine 的 5xx/超时映射为 503，让终端走卡/PIN；
- 引擎不存模板、不比对；1:1/1:N 和阈值都在 face-service；
- 切换 mock ↔ seeta 时，模板模型族不同，必须清库/重新登记，不能混用；
- 真实 `quality.yaw/pitch/roll` 为 `null`；face-service 读取时不要强制转数字。

---

## 11. 自测与实测结果

```bash
cd face-engine

# mock 协议/并发/安全 + 真实 Seeta 集成（缺真实资产时明确 skip）
python3 -m unittest discover -s tests -v

# 只跑真实 Seeta（需要 /tmp 资产）
python3 -m unittest tests.test_seeta_real -v

# 固定 127.0.0.1:3299 的 mock 端到端自测
python3 tests/selftest.py
```

真实集成测试覆盖：

- `1.jpg`（PNG）→ 1024 维、`liveness.passed=true`、`quality.passed=true`、
  `modelFamily=seetaface6`、`bbox`/`landmarks5`；
- `crop2.jpg`（攻击）→ `liveness.passed=false`（Predict=1）；
- `1.jpg` vs `crop1.jpg` 余弦 **0.994929**；`1.jpg` vs `2.jpg` 余弦 **0.722349**。

本机真实耗时（Python 3.14 / 1 worker / 552×348 PNG / ResNet50-1024）：

```text
首次请求 engine elapsedMs=179–374（冷启动波动）
预热后 10 次 engine elapsedMs: min=128 median=138.5 p95=145 max=145
预热后 10 次 wall Ms:          min=132.9 median=142.5 p95=149.8 max=149.8
Docker (python:3.12-slim) 首次请求 elapsedMs=194
InitEngine --check 启动约 1.0s
```

> 不要跑全量 `pnpm build` / `pnpm test`；本 sidecar 的测试只跑 Python。

---

## 12. 故障排查

| 现象 | 排查 |
| --- | --- |
| 启动报 `FACE_ENGINE_HOST 不是 loopback...` | 非 loopback 必须设置 `FACE_ENGINE_TOKEN` |
| 401 | face-service 与 engine 的 `FACE_ENGINE_TOKEN` 不一致 |
| 413 | body/图片 >2MB，或解码后像素 >2500 万 |
| 422 `no_face` | 图像无人脸/关键点失败；让用户重新采集，不要当攻击 |
| 503 `engine_overloaded` | `/healthz` 看 `queueDepth`；调大 workers/queue 或降并发 |
| 503 `engine_timeout` | 看 `elapsedMs`；真实引擎首包较慢，建议 3000–5000ms |
| 启动报缺少 `libFaceAPI.so`/`libSeeta*` | 检查 `FACE_ENGINE_SEETA_LIB_DIR`；`ldd libFaceAPI.so` 看依赖 |
| 启动报缺少 `.csta` | 检查 `FACE_ENGINE_SEETA_MODEL_DIR`；必须含 5 个基础模型 |
| 启动报 `CPU 缺少 AVX2` | `libtennis_haswell.so` 不支持该 CPU；换/重编对应版本 |
| 启动报 model symlink 冲突 | 清理 `FACE_ENGINE_SEETA_RUNTIME_DIR` 下旧的 `model`/`seetaface/model` |
| 端口占用 | selftest 固定 3299；生产默认 3200；先停旧进程 |
| `/healthz` 503 degraded | 引擎未就绪；看启动日志，不要带病上线 |

日志是 JSON 行；任何情况下都不应出现图像/base64/embedding/token。若出现，按安全事件处理。

---

## 13. 遗留问题 / TODO

- [x] 真实 SeetaFace6 ctypes 适配（检测/5 点/活体/1024 维）；
- [x] 预加载依赖库、runtime `seetaface/model` symlink、启动只 chdir 一次；
- [x] 全局锁串行化原生调用；2MB/超时/队列保护；
- [ ] 模型/二进制启动哈希校验、SBOM、离线构建（当前 README 手工哈希）；
- [ ] `yaw/pitch/roll`：需要额外姿态模型/角度输出；当前明确为 `null`；
- [ ] 活体 `real/spoof/fuzzy` 目前是 `Predict` 类别映射（1/0），不是概率；
      阈值/APCER/BPCER 需用现场攻击集标定；
- [ ] `quality` 的 size/Laplacian 阈值需按现场摄像头标定（当前 1.jpg 通过、crop1 模糊拒）；
- [ ] `libtennis_haswell` 仅 AVX2；老 CPU/ARM 需换/重编库；
- [ ] `libFaceAPI.so` 模型路径写死 `seetaface/model`；升级库版本需重新确认；
- [ ] 可选 UDS 监听、Prometheus 指标、ARM/aarch64 构建；
- [ ] 多帧/时序活体（Phase 1 明确不做，不声称挡视频重放）；
- [ ] 真实库/模型不进镜像，生产需固定哈希并做供应链审计。
