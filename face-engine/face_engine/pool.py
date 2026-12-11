"""固定 worker 池 + 有界队列。

设计（见 docs/face-platform-design.md 6.4）：
- worker ≈ CPU 核数 - 1；每个 worker 串行处理请求；
- 队列上限默认 2×worker；队列满立即 503 + Retry-After，不无限排队；
- 单请求超时默认 1500ms；超时直接 503，禁止换模型/回退 mock。

Python 线程无法被安全强杀：超时的任务会被取消排队或继续在 worker 内跑完，
但调用方已经收到 503，不会占用新的队列槽位直到该任务真正结束。
"""

from __future__ import annotations

import threading
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Callable

from .errors import AnalyzeTimeout, EngineError, Overloaded


class AnalysisPool:
    def __init__(self, workers: int, queue_size: int, timeout_ms: int) -> None:
        self._workers = workers
        self._queue_size = queue_size
        self._capacity = workers + queue_size
        self._timeout_s = timeout_ms / 1000.0
        # 槽位 = 正在跑 + 排队；信号量保证总并发有界。
        self._slots = threading.BoundedSemaphore(self._capacity)
        self._executor = ThreadPoolExecutor(
            max_workers=workers,
            thread_name_prefix="face-engine",
        )
        self._lock = threading.Lock()
        self._in_flight = 0
        self._active = 0

    def submit(self, fn: Callable[[], Any]) -> Future:
        if not self._slots.acquire(blocking=False):
            raise Overloaded()

        with self._lock:
            self._in_flight += 1
        try:
            future = self._executor.submit(self._run, fn)
        except BaseException:
            with self._lock:
                self._in_flight -= 1
            self._slots.release()
            raise

        future.add_done_callback(self._done)
        return future

    def _run(self, fn: Callable[[], Any]) -> Any:
        with self._lock:
            self._active += 1
        try:
            return fn()
        finally:
            with self._lock:
                self._active -= 1

    def _done(self, future: Future) -> None:
        # 取一次异常，避免 "exception was never retrieved" 噪声。
        try:
            future.exception()
        except BaseException:
            pass
        finally:
            with self._lock:
                self._in_flight -= 1
            self._slots.release()

    def run(self, fn: Callable[[], Any]) -> Any:
        """提交并等待；超时/重载都以 EngineError 子类抛出。"""
        future = self.submit(fn)
        try:
            return future.result(timeout=self._timeout_s)
        except FutureTimeout:
            future.cancel()
            raise AnalyzeTimeout() from None
        except EngineError:
            raise
        except Exception as exc:
            # 引擎实现里的意外异常不能把 traceback/输入带进响应。
            raise EngineError(
                "engine_failure",
                "人脸引擎内部错误",
                500,
            ) from exc

    def stats(self) -> dict[str, int]:
        with self._lock:
            in_flight = self._in_flight
            active = self._active
        return {
            "capacity": self._capacity,
            "inFlight": in_flight,
            "active": active,
            "queueDepth": max(0, in_flight - active),
        }

    def close(self, *, wait: bool = False) -> None:
        self._executor.shutdown(wait=wait, cancel_futures=True)
