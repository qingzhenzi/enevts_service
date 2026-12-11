"""结构化 JSON 日志。

安全约束：
- 不记录图像、base64、embedding、模板、token、Authorization；
- 字段名包含敏感关键字的直接丢弃，作为最后一道防线；
- 单条日志限制长度，避免把大对象带进日志。
"""

from __future__ import annotations

import json
import sys
import threading
from datetime import datetime, timezone
from typing import Any, TextIO

_LEVELS = {"debug": 10, "info": 20, "warning": 30, "error": 40}

# 字段名命中这些关键字就不写日志，避免调用方误传敏感数据。
_SENSITIVE_KEYWORDS = (
    "image",
    "base64",
    "embedding",
    "vector",
    "template",
    "token",
    "authorization",
    "secret",
    "body",
    "payload",
)

_MAX_VALUE_LENGTH = 300


def _now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _is_sensitive(key: str) -> bool:
    lowered = key.lower()
    return any(word in lowered for word in _SENSITIVE_KEYWORDS)


def _safe_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:_MAX_VALUE_LENGTH].replace("\n", "\\n").replace("\r", "\\r")
    return str(value)[:_MAX_VALUE_LENGTH]


class JsonLogger:
    """线程安全的 JSON 行日志；warning/error 写 stderr，其余写 stdout。"""

    def __init__(
        self,
        level: str = "info",
        *,
        stream: TextIO | None = None,
        error_stream: TextIO | None = None,
    ) -> None:
        self._level = _LEVELS.get(level, _LEVELS["info"])
        self._stream = stream if stream is not None else sys.stdout
        self._error_stream = (
            error_stream if error_stream is not None else sys.stderr
        )
        self._lock = threading.Lock()

    def _write(self, level: str, msg: str, fields: dict[str, Any]) -> None:
        numeric = _LEVELS[level]
        if numeric < self._level:
            return

        record: dict[str, Any] = {
            "ts": _now_iso(),
            "level": level,
            "msg": msg,
        }
        for key, value in fields.items():
            if not isinstance(key, str) or _is_sensitive(key):
                continue
            record[key] = _safe_value(value)

        line = json.dumps(
            record,
            ensure_ascii=False,
            separators=(",", ":"),
            default=str,
        )
        target = self._error_stream if numeric >= _LEVELS["warning"] else self._stream
        with self._lock:
            try:
                target.write(line + "\n")
                target.flush()
            except (OSError, ValueError):
                # 日志失败不能反向影响引擎请求。
                pass

    def debug(self, msg: str, **fields: Any) -> None:
        self._write("debug", msg, fields)

    def info(self, msg: str, **fields: Any) -> None:
        self._write("info", msg, fields)

    def warning(self, msg: str, **fields: Any) -> None:
        self._write("warning", msg, fields)

    def error(self, msg: str, **fields: Any) -> None:
        self._write("error", msg, fields)
