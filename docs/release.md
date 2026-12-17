# 正式发布与代码保护

## 目标

生产环境只运行构建产物，不运行 TypeScript / Python 源码，也不在生产机上临时编译。

- `control`：Nuxt/Nitro 编译产物，生产构建关闭 DevTools、关闭 source map、压缩服务端代码。
- `face-service`：esbuild 打包压缩 → bytenode 编译为 V8 字节码；运行镜像只有 `server.jsc` 和加载器，没有 TS/CJS 源码。
- `engine`：Python 源码用 Nuitka 编译成原生二进制；运行镜像不包含 `face_engine` 的 `.py` 源码。
- 所有镜像只包含运行所需文件，不包含 `.git`、`.env`、测试、日志和构建源码。

## 发布前检查

```bash
git status --short
pnpm test:unit
pnpm exec vitest run tests/e2e/device-api.test.ts tests/e2e/face-flow.test.ts
```

提交代码后再打版本标签，建议镜像标签包含日期和提交号：

```bash
VERSION=$(date +%Y.%m.%d)-$(git rev-parse --short HEAD)
REGISTRY=registry.example.com/enevts
```

## 构建并推送业务镜像

在构建机/CI 上执行，不要在公网生产机上编译：

```bash
# 控制面
docker build -f Dockerfile -t "$REGISTRY/control:$VERSION" .
docker push "$REGISTRY/control:$VERSION"

# 人脸服务（运行时为 bytenode 字节码）
docker build -f face-service/Dockerfile -t "$REGISTRY/face-service:$VERSION" .
docker push "$REGISTRY/face-service:$VERSION"

# 人脸引擎（运行时为 Nuitka 原生二进制）
docker build -f face-engine/Dockerfile -t "$REGISTRY/engine:$VERSION" ./face-engine
docker push "$REGISTRY/engine:$VERSION"
```

生产环境使用 `compose.release.yaml` 覆盖构建配置，只拉取预构建镜像：

```bash
export CONTROL_IMAGE="$REGISTRY/control:$VERSION"
export FACE_SERVICE_IMAGE="$REGISTRY/face-service:$VERSION"
export FACE_ENGINE_IMAGE="$REGISTRY/engine:$VERSION"

docker compose -f compose.prod.yaml -f compose.release.yaml \
  --profile tunnel pull control face-service engine

docker compose -f compose.prod.yaml -f compose.release.yaml \
  --profile tunnel up -d --no-build
```

部署前备份控制面 SQLite 数据目录（包含 WAL/SHM），部署后检查：

```bash
curl -fsS https://events.example.com/health
curl -fsSI https://events.example.com/device/face
```

回滚只需改用上一个版本的三个镜像变量重新执行 `pull` / `up -d --no-build`。

## 进一步加固镜像供应链

- 镜像推到 **私有仓库**，生产机只读拉取权限，禁止开放匿名 pull。
- 建议固定基础镜像版本/摘要（本项目 Node 镜像已固定为 `node:24.22.3-bookworm-slim`，为了 bytenode 字节码与 Node/V8 版本一致）。
- 使用 `cosign` 对镜像签名，生产环境只部署通过签名的镜像。
- 可以用镜像 digest（`@sha256:...`）代替可变的 `latest` 标签。
- 不要将 `.env`、`data/`、源码仓库或 `.git` 目录复制到生产机镜像层里。
- 控制面服务当前使用 SQLite + 单实例；发布时不要水平扩多个 control 副本（WebSocket、限流、去重都在进程内）。

## 代码保护能力边界

- 浏览器端 SPA 代码（`app/pages/device/face.vue` 等）最终会发送到浏览器，前端代码不可能做到不可还原；这里保护的是服务端源码和密钥配置。
- `face-service` 的 bytenode 是 V8 字节码，不是加密；有工具可以把字节码部分还原为伪代码，但比直接拿到 TS 源文件困难得多。
- `engine` 的 Nuitka 产物是原生二进制，不含 Python `.py` 源码；逆向分析门槛更高，但任何本地可执行文件都不可能绝对防止逆向。
- `control` 的 Nitro 输出是压缩后的 ESM JS；Nitro 的动态路由/ESM 结构不适合直接套 bytenode。它的主要保护来自：不携带源码和 source map、不在生产机编译、镜像私有化、主机访问控制。
- `PyArmor` 是商业 Python 代码混淆/加密工具（需要授权，Pro 版提供更强保护）；当前采用开源 Nuitka 编译，已有运行时不需要额外的 Python 源码。若后续购买 PyArmor，可以在 Nuitka 之外再加一层保护。
