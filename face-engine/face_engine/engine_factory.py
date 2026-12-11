"""按 FACE_ENGINE_PROVIDER 选择引擎；未知 provider 直接失败。"""

from __future__ import annotations

from typing import Any

from .config import EngineConfig, SUPPORTED_PROVIDERS
from .log import JsonLogger
from .mock_engine import MockEngine
from .seeta_engine import SeetaEngine


def create_engine(config: EngineConfig, logger: JsonLogger | None = None) -> Any:
    _ = logger
    if config.provider == "mock":
        return MockEngine(config)
    if config.provider == "seeta":
        return SeetaEngine(config)
    raise ValueError(
        f"未知引擎 provider：{config.provider!r}，只支持 {SUPPORTED_PROVIDERS}"
    )
