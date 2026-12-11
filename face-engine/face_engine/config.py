"""face-engine 配置。

所有安全相关项在启动时校验：配置错了宁可不启动，也不要带着“看起来能用”的弱配置上线。
"""

from __future__ import annotations

import ipaddress
import os
from dataclasses import dataclass, field

# 契约要求：单图、body ≤2MB；这里把它做成不可突破的硬上限。
BODY_LIMIT_BYTES = 2 * 1024 * 1024
# 服务端唯一模型档位：ResNet50-1024。禁止在服务端混用 512 维边缘模型。
SUPPORTED_DIM = 1024
SUPPORTED_PROVIDERS = ("mock", "seeta")
SUPPORTED_LOG_LEVELS = ("debug", "info", "warning", "error")


class ConfigError(ValueError):
    """配置错误：进程启动失败，不进入服务状态。"""


@dataclass(frozen=True)
class EngineConfig:
    provider: str
    host: str
    port: int
    token: str
    workers: int
    queue_size: int
    timeout_ms: int
    read_timeout_ms: int
    max_body_bytes: int
    model: str
    model_family: str
    engine_version: str
    dim: int
    liveness_threshold: float
    mock_delay_ms: int
    seeta_lib_dir: str
    seeta_model_dir: str
    seeta_runtime_dir: str
    log_level: str
    warnings: tuple[str, ...] = field(default_factory=tuple)


def _env_str(
    env: dict[str, str],
    name: str,
    default: str = "",
    *,
    allow_empty: bool = True,
) -> str:
    raw = env.get(name)
    value = default if raw is None else str(raw).strip()
    if not value and not allow_empty:
        raise ConfigError(f"{name} 不能为空")
    return value


def _env_int(
    env: dict[str, str],
    name: str,
    default: int,
    *,
    minimum: int,
    maximum: int,
) -> int:
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = int(str(raw).strip())
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是整数") from exc
    if value < minimum or value > maximum:
        raise ConfigError(f"{name} 必须在 {minimum}..{maximum} 之间")
    return value


def _env_float(
    env: dict[str, str],
    name: str,
    default: float,
    *,
    minimum: float,
    maximum: float,
) -> float:
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = float(str(raw).strip())
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是数字") from exc
    if value < minimum or value > maximum:
        raise ConfigError(f"{name} 必须在 {minimum}..{maximum} 之间")
    return value


def _default_workers() -> int:
    """worker 池默认 ≈ 可用 CPU 核数 - 1。"""
    process_cpu_count = getattr(os, "process_cpu_count", None)
    if callable(process_cpu_count):
        count = process_cpu_count() or 2
    else:
        try:
            count = len(os.sched_getaffinity(0))
        except (AttributeError, OSError):
            count = os.cpu_count() or 2
    return max(1, count - 1)


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _absolute_dir(value: str) -> str:
    return os.path.abspath(os.path.expanduser(value))


def load_config(env: dict[str, str] | None = None) -> EngineConfig:
    """从环境变量加载配置；不读取任何图像/模型内容。"""
    source = dict(os.environ if env is None else env)
    warnings: list[str] = []

    provider = _env_str(source, "FACE_ENGINE_PROVIDER", "seeta").lower()
    if provider not in SUPPORTED_PROVIDERS:
        raise ConfigError("FACE_ENGINE_PROVIDER 只能是 mock 或 seeta")

    dim = _env_int(
        source,
        "FACE_ENGINE_DIM",
        SUPPORTED_DIM,
        minimum=1,
        maximum=4096,
    )
    if dim != SUPPORTED_DIM:
        raise ConfigError("服务端引擎只支持 ResNet50-1024，FACE_ENGINE_DIM 必须为 1024")

    host = _env_str(source, "FACE_ENGINE_HOST", "127.0.0.1") or "127.0.0.1"
    port = _env_int(source, "FACE_ENGINE_PORT", 3200, minimum=1, maximum=65535)

    token = _env_str(source, "FACE_ENGINE_TOKEN", "")
    if not token and not _is_loopback(host):
        raise ConfigError(
            "FACE_ENGINE_HOST 不是 loopback 时必须设置 FACE_ENGINE_TOKEN；"
            "引擎不允许无鉴权暴露到网络"
        )
    if not token:
        warnings.append(
            "未设置 FACE_ENGINE_TOKEN：仅允许 loopback 开发使用，生产必须设置 token"
        )
    elif len(token) < 16:
        warnings.append("FACE_ENGINE_TOKEN 偏短，建议至少 16 个字符")

    default_workers = _default_workers()
    workers = _env_int(
        source, "FACE_ENGINE_WORKERS", default_workers, minimum=1, maximum=64
    )
    queue_size = _env_int(
        source, "FACE_ENGINE_QUEUE", workers * 2, minimum=0, maximum=1024
    )
    timeout_ms = _env_int(
        source, "FACE_ENGINE_TIMEOUT_MS", 1500, minimum=50, maximum=60000
    )
    read_timeout_ms = _env_int(
        source, "FACE_ENGINE_READ_TIMEOUT_MS", 10000, minimum=500, maximum=60000
    )

    max_body_bytes = _env_int(
        source,
        "FACE_ENGINE_MAX_BODY_BYTES",
        BODY_LIMIT_BYTES,
        minimum=1024,
        maximum=BODY_LIMIT_BYTES,
    )
    if max_body_bytes > BODY_LIMIT_BYTES:
        raise ConfigError("FACE_ENGINE_MAX_BODY_BYTES 不能超过 2MB（/v1/analyze 契约）")

    if provider == "mock":
        default_model = "mock-seetaface6-resnet50-1024"
        default_family = "mock"
        default_version = "mock-0.1.0"
        warnings.append(
            "FACE_ENGINE_PROVIDER=mock：只用于联调，不会做真实人脸识别；"
            "mock 模板不能与 SeetaFace6 模板混用"
        )
    else:
        default_model = "seetaface6-resnet50-1024"
        default_family = "seetaface6"
        default_version = "6.x"
        warnings.append(
            "FACE_ENGINE_PROVIDER=seeta：使用真实 SeetaFace6（ResNet50-1024）；"
            "库/模型缺失或 InitEngine 失败会启动失败，不会回退到 mock"
        )

    model = _env_str(source, "FACE_ENGINE_MODEL", default_model, allow_empty=False)
    if len(model) > 64:
        raise ConfigError("FACE_ENGINE_MODEL 最长 64 字符")
    model_family = _env_str(
        source, "FACE_ENGINE_MODEL_FAMILY", default_family, allow_empty=False
    )
    if len(model_family) > 32:
        raise ConfigError("FACE_ENGINE_MODEL_FAMILY 最长 32 字符")
    engine_version = _env_str(
        source, "FACE_ENGINE_VERSION", default_version, allow_empty=False
    )
    if len(engine_version) > 32:
        raise ConfigError("FACE_ENGINE_VERSION 最长 32 字符")

    liveness_threshold = _env_float(
        source, "FACE_ENGINE_LIVENESS_THRESHOLD", 0.5, minimum=0.0, maximum=1.0
    )
    mock_delay_ms = _env_int(
        source, "FACE_ENGINE_MOCK_DELAY_MS", 0, minimum=0, maximum=10000
    )

    seeta_lib_dir = _absolute_dir(
        _env_str(source, "FACE_ENGINE_SEETA_LIB_DIR", "./native/lib")
        or "./native/lib"
    )
    seeta_model_dir = _absolute_dir(
        _env_str(source, "FACE_ENGINE_SEETA_MODEL_DIR", "./models/seetaface6")
        or "./models/seetaface6"
    )
    # 留空表示启动时在系统临时目录创建 runtime（内含 seetaface/model symlink）；
    # 生产可用 FACE_ENGINE_SEETA_RUNTIME_DIR 指定可写目录。
    seeta_runtime_dir_raw = _env_str(source, "FACE_ENGINE_SEETA_RUNTIME_DIR", "")
    seeta_runtime_dir = (
        _absolute_dir(seeta_runtime_dir_raw) if seeta_runtime_dir_raw else ""
    )

    log_level = _env_str(source, "FACE_ENGINE_LOG_LEVEL", "info").lower()
    if log_level not in SUPPORTED_LOG_LEVELS:
        raise ConfigError("FACE_ENGINE_LOG_LEVEL 只能是 debug/info/warning/error")

    if workers > default_workers:
        warnings.append(
            f"FACE_ENGINE_WORKERS={workers} 大于可用 CPU 建议值 {default_workers}，"
            "可能增加上下文切换"
        )

    return EngineConfig(
        provider=provider,
        host=host,
        port=port,
        token=token,
        workers=workers,
        queue_size=queue_size,
        timeout_ms=timeout_ms,
        read_timeout_ms=read_timeout_ms,
        max_body_bytes=max_body_bytes,
        model=model,
        model_family=model_family,
        engine_version=engine_version,
        dim=dim,
        liveness_threshold=liveness_threshold,
        mock_delay_ms=mock_delay_ms,
        seeta_lib_dir=seeta_lib_dir,
        seeta_model_dir=seeta_model_dir,
        seeta_runtime_dir=seeta_runtime_dir,
        log_level=log_level,
        warnings=tuple(warnings),
    )
