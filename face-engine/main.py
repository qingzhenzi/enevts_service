#!/usr/bin/env python3
"""face-engine sidecar 入口。

用法：
    python3 main.py                 # 按环境变量启动
    python3 main.py --check         # 只校验配置/引擎是否可用，不监听端口
    python3 main.py --version
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from typing import Sequence

from face_engine import __version__
from face_engine.config import ConfigError, load_config
from face_engine.engine_factory import create_engine
from face_engine.log import JsonLogger
from face_engine.server import run


def _startup_error(message: str) -> int:
    """配置阶段还没有 logger，直接输出一条不含敏感信息 JSON。"""
    record = {
        "ts": datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z"),
        "level": "error",
        "msg": "engine.config.invalid",
        "message": message,
    }
    print(json.dumps(record, ensure_ascii=False), file=sys.stderr)
    return 2


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Enevts 人脸引擎 sidecar（SeetaFace6 / mock）",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="只校验配置和引擎可用性，不监听端口",
    )
    parser.add_argument(
        "--version",
        action="store_true",
        help="打印版本号后退出",
    )
    args = parser.parse_args(argv)

    if args.version:
        print(__version__)
        return 0

    try:
        config = load_config()
    except ConfigError as exc:
        return _startup_error(str(exc))

    logger = JsonLogger(config.log_level)

    if args.check:
        for warning in config.warnings:
            logger.warning("engine.startup.warning", warning=warning)
        try:
            engine = create_engine(config, logger)
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "engine.check.failed",
                provider=config.provider,
                errorType=type(exc).__name__,
                message=str(exc),
            )
            return 2

        info = engine.health()
        engine.close()
        logger.info(
            "engine.check.ok",
            provider=config.provider,
            model=config.model,
            modelFamily=config.model_family,
            engineVersion=config.engine_version,
            dim=config.dim,
            ready=info.get("ready", False),
        )
        # CLI 自检给一条稳定、可 grep 的成功输出（不含 token/路径细节）。
        print(
            json.dumps(
                {
                    "check": "ok",
                    "provider": config.provider,
                    "model": config.model,
                    "modelFamily": config.model_family,
                    "engineVersion": config.engine_version,
                    "dim": config.dim,
                    "ready": bool(info.get("ready", False)),
                },
                ensure_ascii=False,
            )
        )
        return 0

    return run(config, logger)


if __name__ == "__main__":
    raise SystemExit(main())
