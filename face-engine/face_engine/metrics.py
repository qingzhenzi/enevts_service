"""最小指标计数：只用于 /healthz 排障，不引入 Prometheus 依赖。"""

from __future__ import annotations

import os
import resource
import threading
import time


class Metrics:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._values: dict[str, int] = {}

    def incr(self, key: str, amount: int = 1) -> None:
        with self._lock:
            self._values[key] = self._values.get(key, 0) + amount

    def snapshot(self) -> dict[str, int]:
        with self._lock:
            return dict(self._values)


_cpu_last: tuple[float, float] | None = None
_cpu_lock = threading.Lock()


def process_resources() -> dict[str, float]:
    """本进程资源占用：CPU%（两次 process_time 差值/墙钟，按全部核数折算容量百分比）与 RSS 字节数。

    RSS 优先读 /proc/self/status 的 VmRSS（当前值）；不可用时回退 ru_maxrss（峰值，Linux 为 KB）。
    """
    global _cpu_last
    cpu_time = time.process_time()
    now = time.monotonic()
    cpu_percent = 0.0
    with _cpu_lock:
        if _cpu_last is not None:
            cpu_delta, at = _cpu_last
            elapsed = now - at
            if elapsed > 0:
                cpu_percent = (cpu_time - cpu_delta) / elapsed * 100 / max(1, os.cpu_count() or 1)
        _cpu_last = (cpu_time, now)

    rss_bytes = 0
    try:
        with open("/proc/self/status", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("VmRSS:"):
                    rss_bytes = int(line.split()[1]) * 1024
                    break
    except (OSError, ValueError, IndexError):
        rss_bytes = 0
    if rss_bytes <= 0:
        try:
            rss_bytes = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss) * 1024
        except (OSError, ValueError):
            rss_bytes = 0
    return {"cpuPercent": round(cpu_percent, 2), "rssBytes": float(rss_bytes)}
