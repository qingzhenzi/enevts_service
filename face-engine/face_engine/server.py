"""face-engine HTTP sidecar。

协议（docs/face-platform-design.md 6.3）：
- GET  /healthz      健康检查（模型/版本/队列）
- POST /v1/analyze   单图分析，Bearer token，JSON，body ≤2MB

安全/稳定性：
- 只监听配置的地址，默认 loopback；非 loopback 必须有 token；
- 固定 worker 池 + 有界队列，满则 503 + Retry-After；
- 单请求超时（默认 1500ms），超时 503；
- 不落盘、不记录图像/base64/embedding；每个响应后关闭连接，避免半开连接占槽。
"""

from __future__ import annotations

import base64
import binascii
import hmac
import json
import re
import signal
import socket
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from . import __version__
from .config import EngineConfig
from .engine_factory import create_engine
from .errors import (
    AnalyzeTimeout,
    BadRequest,
    EngineError,
    LengthRequired,
    MethodNotAllowed,
    NotFound,
    Overloaded,
    PayloadTooLarge,
    SeetaUnavailableError,
    Unauthorized,
    UnsupportedMediaType,
)
from .log import JsonLogger
from .metrics import Metrics, process_resources
from .pool import AnalysisPool

_ALLOWED_PURPOSES = ("enroll", "verify", "identify")
_ALLOWED_WANT = ("embedding", "liveness", "quality", "landmarks")
_ALL_WANT = _ALLOWED_WANT
_SUPPORTED_MIMES = ("image/jpeg", "image/png", "image/webp")
_MIME_ALIASES = {"image/jpg": "image/jpeg"}
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def _request_id_from(headers: Any) -> str:
    raw = (headers.get("X-Request-Id") or "").strip()
    if _REQUEST_ID_RE.match(raw):
        return raw
    return uuid.uuid4().hex[:16]


def _detect_mime(image: bytes) -> str | None:
    if image.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if image.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(image) >= 12 and image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        return "image/webp"
    return None


def _parse_mime(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise BadRequest("mime 必须是非空字符串")
    mime = value.strip().lower()
    mime = _MIME_ALIASES.get(mime, mime)
    if mime not in _SUPPORTED_MIMES:
        raise UnsupportedMediaType("只支持 image/jpeg、image/png、image/webp")
    return mime


def _parse_purpose(value: Any) -> str:
    if not isinstance(value, str):
        raise BadRequest("purpose 必须是字符串")
    purpose = value.strip().lower()
    if purpose not in _ALLOWED_PURPOSES:
        raise BadRequest("purpose 只能是 enroll、verify、identify")
    return purpose


def _parse_want(value: Any) -> tuple[str, ...]:
    if value is None:
        return _ALL_WANT
    if not isinstance(value, list):
        raise BadRequest("want 必须是字符串数组")
    if not value:
        # 省略或空数组都表示全部字段，兼容旧调用方。
        return _ALL_WANT

    requested: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise BadRequest("want 必须是字符串数组")
        name = item.strip()
        if name not in _ALLOWED_WANT:
            raise BadRequest(f"want 包含未知字段：{name[:32]}")
        if name not in requested:
            requested.append(name)
    return tuple(requested)


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    """限制同时存在的连接线程数，避免连接洪泛拖垮进程。"""

    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False
    request_queue_size = 128

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        *,
        max_connections: int,
    ) -> None:
        self._connection_slots = threading.BoundedSemaphore(max(1, max_connections))
        super().__init__(server_address, handler_cls)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._connection_slots.acquire(blocking=False):
            # 最后一道连接级保护：直接断开，不创建新线程。
            try:
                request.close()
            except OSError:
                pass
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._connection_slots.release()
            raise

    def shutdown_request(self, request: Any) -> None:
        try:
            super().shutdown_request(request)
        finally:
            self._connection_slots.release()


class EngineRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "enevts-face-engine"
    sys_version = ""

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(self.server.read_timeout_s)  # type: ignore[attr-defined]
        self._request_id = ""
        self._headers_sent = False
        self._response_status = 500

    def log_request(self, code: Any = "-", size: Any = "-") -> None:
        # 统一走 _dispatch 的结构化 access log，避免默认日志重复。
        return None

    def log_message(self, format: str, *args: Any) -> None:
        return None

    def log_error(self, format: str, *args: Any) -> None:
        # 只写格式串，不拼 args：args 可能包含原始请求行（可能被塞入 base64）。
        self.server.logger.warning(  # type: ignore[attr-defined]
            "engine.http.error",
            detail=format,
            requestId=self._request_id or "-",
        )

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self._dispatch("OPTIONS")

    # ---- 路由 -------------------------------------------------------------

    def _dispatch(self, method: str) -> None:
        started = time.perf_counter()
        self._request_id = _request_id_from(self.headers)
        self._response_status = 500
        path = urlsplit(self.path).path or "/"

        try:
            self._route(method, path)
        except EngineError as exc:
            self._response_status = exc.status
            try:
                self._send_error(exc)
            except OSError:
                self.close_connection = True
        except (BrokenPipeError, ConnectionResetError):
            self._response_status = 499
            self.close_connection = True
        except (socket.timeout, TimeoutError):
            self._response_status = 408
            self.close_connection = True
            try:
                self._send_error(
                    EngineError("request_timeout", "读取请求超时", 408)
                )
            except OSError:
                pass
        except Exception as exc:  # noqa: BLE001 - 最后一道兜底，不能把异常带进响应
            self._response_status = 500
            self.server.logger.error(  # type: ignore[attr-defined]
                "engine.request.unhandled",
                requestId=self._request_id,
                errorType=type(exc).__name__,
            )
            try:
                self._send_error(
                    EngineError("internal_error", "引擎内部错误", 500)
                )
            except OSError:
                pass
        finally:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            # 只记录已知路由，避免把恶意 URL 里的数据写进日志。
            safe_path = path if path in ("/healthz", "/v1/analyze") else "<unknown>"
            self.server.metrics.incr("requests")  # type: ignore[attr-defined]
            self.server.metrics.incr(  # type: ignore[attr-defined]
                f"status_{self._response_status}"
            )
            self.server.logger.info(  # type: ignore[attr-defined]
                "engine.request",
                method=method,
                path=safe_path,
                status=self._response_status,
                durationMs=elapsed_ms,
                requestId=self._request_id or "-",
            )

    def _route(self, method: str, path: str) -> None:
        if path == "/healthz":
            if method not in ("GET", "HEAD"):
                raise MethodNotAllowed("只支持 GET/HEAD", allow="GET, HEAD")
            self._health()
            return
        if path == "/v1/analyze":
            if method != "POST":
                raise MethodNotAllowed("只支持 POST", allow="POST")
            self._analyze()
            return
        raise NotFound("接口不存在")

    # ---- 健康检查 ---------------------------------------------------------

    def _health(self) -> None:
        server = self.server
        info = server.engine.health()
        ready = bool(info.get("ready", False))
        stats = server.pool.stats()
        payload = {
            "status": "ok" if ready else "degraded",
            "service": "face-engine",
            "version": __version__,
            "provider": server.config.provider,
            "mock": bool(info.get("mock", server.config.provider == "mock")),
            "model": info.get("model", server.config.model),
            "modelFamily": info.get("modelFamily", server.config.model_family),
            "engineVersion": info.get("engineVersion", server.config.engine_version),
            "dim": info.get("dim", server.config.dim),
            "ready": ready,
            "uptimeSec": round(time.monotonic() - server.started_at, 1),
            "workers": server.config.workers,
            "queueSize": server.config.queue_size,
            "queueDepth": stats["queueDepth"],
            "active": stats["active"],
            "capacity": stats["capacity"],
            "limits": {
                "maxBodyBytes": server.config.max_body_bytes,
                "timeoutMs": server.config.timeout_ms,
            },
            "metrics": server.metrics.snapshot(),
            "resources": process_resources(),
        }
        self._send_json(200 if ready else 503, payload)

    # ---- 分析 -------------------------------------------------------------

    def _analyze(self) -> None:
        self._require_auth()
        payload = self._read_json()
        if not isinstance(payload, dict):
            raise BadRequest("请求体必须是 JSON 对象")

        mime = _parse_mime(payload.get("mime"))
        purpose = _parse_purpose(payload.get("purpose"))
        want = _parse_want(payload.get("want"))
        image_b64 = payload.get("image")
        if not isinstance(image_b64, str) or not image_b64.strip():
            raise BadRequest("image 必须是非空 base64 字符串")
        if image_b64.lstrip().startswith("data:"):
            raise BadRequest("image 不能包含 data URL 前缀")

        max_body = self.server.config.max_body_bytes
        if len(image_b64) > (max_body * 4 // 3) + 16:
            raise PayloadTooLarge("图像 base64 超过上限")
        try:
            image = base64.b64decode(image_b64, validate=True)
        except (binascii.Error, ValueError):
            raise BadRequest("image 不是合法的 base64") from None

        if len(image) < 16:
            raise BadRequest("图片太小")
        if len(image) > max_body:
            raise PayloadTooLarge("图像超过上限")

        detected = _detect_mime(image)
        if detected is None:
            raise BadRequest("图片格式无法识别，只支持 JPEG/PNG/WebP")
        if detected != mime:
            raise BadRequest("mime 与图片实际格式不一致")

        metrics = self.server.metrics
        metrics.incr("analyze")
        started = time.perf_counter()
        engine = self.server.engine
        try:
            result = self.server.pool.run(
                lambda: engine.analyze(
                    image=image,
                    mime=mime,
                    purpose=purpose,
                    want=want,
                )
            )
        except AnalyzeTimeout:
            metrics.incr("analyze_timeout")
            raise
        except Overloaded:
            metrics.incr("analyze_overloaded")
            raise
        except EngineError:
            metrics.incr("analyze_error")
            raise
        except Exception as exc:  # noqa: BLE001
            metrics.incr("analyze_error")
            self.server.logger.error(
                "engine.analyze.failed",
                requestId=self._request_id,
                errorType=type(exc).__name__,
            )
            raise EngineError("engine_failure", "人脸引擎内部错误", 500) from exc

        if not isinstance(result, dict):
            metrics.incr("analyze_error")
            raise EngineError("engine_bad_response", "人脸引擎返回格式错误", 500)

        result.setdefault(
            "elapsedMs",
            int((time.perf_counter() - started) * 1000),
        )
        metrics.incr("analyze_ok")

        liveness = result.get("liveness")
        quality = result.get("quality")
        self.server.logger.info(
            "engine.analyze.ok",
            requestId=self._request_id,
            purpose=purpose,
            model=result.get("model"),
            dim=result.get("dim"),
            livenessPassed=(
                liveness.get("passed") if isinstance(liveness, dict) else None
            ),
            qualityPassed=(
                quality.get("passed") if isinstance(quality, dict) else None
            ),
            elapsedMs=result.get("elapsedMs"),
        )
        self._send_json(200, result)

    # ---- 鉴权/读取 --------------------------------------------------------

    def _require_auth(self) -> None:
        expected = self.server.config.token
        if not expected:
            return
        header = self.headers.get("Authorization") or ""
        scheme, _, value = header.partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(
            value.strip().encode("utf-8"),
            expected.encode("utf-8"),
        ):
            raise Unauthorized()

    def _read_json(self) -> Any:
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0]
        if content_type.strip().lower() != "application/json":
            raise UnsupportedMediaType("Content-Type 必须是 application/json")

        body = self._read_body()
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError:
            raise BadRequest("请求体必须是 UTF-8 编码的 JSON") from None
        try:
            return json.loads(text)
        except (json.JSONDecodeError, RecursionError):
            raise BadRequest("请求体不是合法的 JSON") from None

    def _read_body(self) -> bytes:
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").strip().lower()
        if transfer_encoding and transfer_encoding != "identity":
            self.close_connection = True
            raise LengthRequired("不支持 Transfer-Encoding，请使用 Content-Length")

        values = self.headers.get_all("Content-Length") or []
        if len(values) != 1:
            self.close_connection = True
            raise LengthRequired("必须提供唯一的 Content-Length")

        raw_length = values[0].strip()
        if not raw_length.isdigit():
            self.close_connection = True
            raise BadRequest("Content-Length 必须是非负整数")
        length = int(raw_length)
        if length <= 0:
            self.close_connection = True
            raise BadRequest("请求体不能为空")

        limit = self.server.config.max_body_bytes
        if length > limit:
            self.close_connection = True
            raise PayloadTooLarge(f"请求体超过 {limit} 字节上限")

        chunks: list[bytes] = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 64 * 1024))
            if not chunk:
                self.close_connection = True
                raise BadRequest("请求体不完整")
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    # ---- 响应 -------------------------------------------------------------

    def _send_error(self, exc: EngineError) -> None:
        headers: dict[str, str] = {}
        if exc.retry_after is not None:
            headers["Retry-After"] = str(exc.retry_after)
        if exc.status == 401:
            headers["WWW-Authenticate"] = "Bearer"
        if exc.allow:
            headers["Allow"] = exc.allow
        self._send_json(
            exc.status,
            {
                "error": exc.code,
                "message": exc.message,
                "requestId": self._request_id or "-",
            },
            headers=headers,
        )

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        if self._headers_sent:
            return
        body = json.dumps(
            payload,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")

        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Request-Id", self._request_id or "-")
        self.send_header("Connection", "close")
        self.close_connection = True
        if headers:
            for key, value in headers.items():
                self.send_header(key, value)
        self.end_headers()
        self._headers_sent = True
        self._response_status = status

        if self.command != "HEAD":
            self.wfile.write(body)


def create_server(
    config: EngineConfig,
    *,
    engine: Any = None,
    logger: JsonLogger | None = None,
    max_connections: int | None = None,
) -> BoundedThreadingHTTPServer:
    logger = logger or JsonLogger(config.log_level)
    if engine is None:
        engine = create_engine(config, logger)

    pool = AnalysisPool(config.workers, config.queue_size, config.timeout_ms)
    try:
        server = BoundedThreadingHTTPServer(
            (config.host, config.port),
            EngineRequestHandler,
            max_connections=max_connections
            or (config.workers + config.queue_size + 16),
        )
    except BaseException:
        pool.close(wait=False)
        raise

    server.config = config  # type: ignore[attr-defined]
    server.engine = engine  # type: ignore[attr-defined]
    server.logger = logger  # type: ignore[attr-defined]
    server.pool = pool  # type: ignore[attr-defined]
    server.metrics = Metrics()  # type: ignore[attr-defined]
    server.started_at = time.monotonic()  # type: ignore[attr-defined]
    server.read_timeout_s = config.read_timeout_ms / 1000.0  # type: ignore[attr-defined]
    return server


def run(config: EngineConfig, logger: JsonLogger | None = None) -> int:
    """启动 sidecar；返回进程退出码（0 正常，2 启动失败）。"""
    logger = logger or JsonLogger(config.log_level)
    for warning in config.warnings:
        logger.warning("engine.startup.warning", warning=warning)

    try:
        engine = create_engine(config, logger)
    except SeetaUnavailableError as exc:
        logger.error(
            "engine.startup.failed",
            provider=config.provider,
            message=str(exc),
        )
        return 2
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "engine.startup.failed",
            provider=config.provider,
            errorType=type(exc).__name__,
            message=str(exc),
        )
        return 2

    try:
        server = create_server(config, engine=engine, logger=logger)
    except OSError as exc:
        logger.error("engine.startup.failed", message=f"端口监听失败：{exc}")
        engine.close()
        return 2
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "engine.startup.failed",
            errorType=type(exc).__name__,
            message=str(exc),
        )
        engine.close()
        return 2

    logger.info(
        "engine.started",
        host=config.host,
        port=config.port,
        provider=config.provider,
        model=config.model,
        modelFamily=config.model_family,
        engineVersion=config.engine_version,
        dim=config.dim,
        workers=config.workers,
        queueSize=config.queue_size,
        timeoutMs=config.timeout_ms,
        maxRequestBytes=config.max_body_bytes,
    )

    stop_event = threading.Event()

    def _serve() -> None:
        try:
            server.serve_forever(poll_interval=0.2)
        except BaseException as exc:  # noqa: BLE001
            logger.error(
                "engine.http.crashed",
                errorType=type(exc).__name__,
            )
            stop_event.set()

    http_thread = threading.Thread(
        target=_serve,
        name="face-engine-http",
        daemon=True,
    )
    http_thread.start()

    old_handlers: dict[int, Any] = {}

    def _request_stop(signum: int, _frame: Any) -> None:
        logger.info("engine.stopping", signal=signum)
        stop_event.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            old_handlers[sig] = signal.signal(sig, _request_stop)
        except (ValueError, OSError):
            pass

    try:
        while http_thread.is_alive() and not stop_event.wait(0.5):
            pass
    finally:
        stop_event.set()
        if http_thread.is_alive():
            server.shutdown()
        http_thread.join(timeout=5.0)
        server.server_close()
        # 给正在分析的任务一个短暂收尾窗口，避免关闭引擎资源时仍有 worker 在使用。
        drain_deadline = time.monotonic() + 5.0
        while (
            server.pool.stats()["inFlight"] > 0
            and time.monotonic() < drain_deadline
        ):
            time.sleep(0.05)
        server.pool.close(wait=False)
        engine.close()
        for sig, handler in old_handlers.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass
        logger.info("engine.stopped")

    return 0
