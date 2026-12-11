"""确定性 mock 引擎。

用途：
- 在未编译 SeetaFace6 的机器上跑通 face-service → face-engine 的协议、并发、超时；
- 用同一张图得到同一组 1024 维向量、活体/质量分数，便于测试断言。

它不是人脸识别：不检测人脸、不判断真实活体，生产必须切到 seeta。
"""

from __future__ import annotations

import hashlib
import math
import time
from typing import Any

from .config import EngineConfig

_MOCK_MARKER = b"MOCKFACE:"
_ALL_WANT = ("embedding", "liveness", "quality", "landmarks")


def _unit(digest: bytes, index: int) -> float:
    """把 digest 的第 index 个 4 字节映射到 [0, 1]。"""
    offset = index * 4
    chunk = digest[offset : offset + 4]
    return int.from_bytes(chunk, "big") / 0xFFFFFFFF


def _seed(image: bytes) -> str:
    """优先使用 MOCKFACE:<seed> 标记，否则用整图 sha256。

    标记只用于测试：真实图片不会包含 MOCKFACE: 文本。
    """
    at = image.find(_MOCK_MARKER)
    if at >= 0:
        tail = image[at + len(_MOCK_MARKER) :]
        end = len(tail)
        for separator in (b"\n", b"\r", b"\x00"):
            index = tail.find(separator)
            if index >= 0:
                end = min(end, index)
        text = tail[: min(end, 64)].decode("utf-8", "replace").strip()
        if text:
            return text
    return hashlib.sha256(image).hexdigest()


def _embedding(seed: str, dim: int) -> list[float]:
    """确定性 1024 维向量，L2 归一化；同一 seed 永远得到同一结果。"""
    material = hashlib.shake_256(
        f"{seed}:{dim}:embedding".encode("utf-8")
    ).digest(dim * 4)
    values: list[float] = []
    for index in range(dim):
        chunk = material[index * 4 : (index + 1) * 4]
        value = int.from_bytes(chunk, "big") / 0xFFFFFFFF * 2.0 - 1.0
        values.append(value)

    norm = math.sqrt(sum(value * value for value in values))
    if norm == 0.0:
        values[0] = 1.0
        norm = 1.0
    return [round(value / norm, 6) for value in values]


def _liveness(seed: str, image: bytes, threshold: float) -> dict[str, Any]:
    digest = hashlib.sha256(f"{seed}:liveness".encode("utf-8")).digest()

    if b"NOLIVE" in image:
        # 模拟照片/屏幕攻击：spoof 占优，passed=false。
        return {"passed": False, "real": 0.02, "spoof": 0.96, "fuzzy": 0.02, "score": 0.02}

    if b"FUZZY" in image:
        # 模拟模糊/遮挡导致的活体不确定：让人重试，不直接判攻击。
        return {"passed": False, "real": 0.30, "spoof": 0.10, "fuzzy": 0.60, "score": 0.30}

    real = 0.90 + 0.09 * _unit(digest, 0)
    spoof = 0.005 + 0.02 * _unit(digest, 1)
    fuzzy = 0.005 + 0.02 * _unit(digest, 2)
    total = real + spoof + fuzzy
    real, spoof, fuzzy = real / total, spoof / total, fuzzy / total
    passed = real >= threshold and fuzzy < 0.5
    return {
        "passed": passed,
        "real": round(real, 4),
        "spoof": round(spoof, 4),
        "fuzzy": round(fuzzy, 4),
        "score": round(real, 4),
    }


def _quality(seed: str, image: bytes) -> dict[str, Any]:
    digest = hashlib.sha256(f"{seed}:quality".encode("utf-8")).digest()

    blur = round(0.03 + 0.09 * _unit(digest, 0), 4)
    yaw = round(-6.0 + 12.0 * _unit(digest, 1), 2)
    pitch = round(-5.0 + 10.0 * _unit(digest, 2), 2)
    roll = round(-4.0 + 8.0 * _unit(digest, 3), 2)
    size = 170 + int(_unit(digest, 4) * 45)
    score = round(0.86 + 0.13 * _unit(digest, 5), 4)
    bad_quality = b"BADQUALITY" in image
    if bad_quality:
        # 模拟严重模糊/质量不合格：passed=false，但仍然是 200 响应，
        # 由 face-service 决定是否让用户重试。
        blur = 0.62
        score = 0.31

    passed = (
        not bad_quality
        and blur <= 0.35
        and abs(yaw) <= 20.0
        and abs(pitch) <= 18.0
        and abs(roll) <= 18.0
        and size >= 120
        and score >= 0.5
    )
    return {
        "passed": passed,
        "score": score,
        "blur": blur,
        "yaw": yaw,
        "pitch": pitch,
        "roll": roll,
        "size": int(size),
    }


def _layout(seed: str, size: int) -> tuple[list[int], list[list[float]]]:
    digest = hashlib.sha256(f"{seed}:layout".encode("utf-8")).digest()
    x = 40 + int(_unit(digest, 0) * 80)
    y = 30 + int(_unit(digest, 1) * 60)
    bbox = [x, y, int(size), int(size)]
    landmarks = [
        [round(x + size * 0.32, 1), round(y + size * 0.42, 1)],
        [round(x + size * 0.68, 1), round(y + size * 0.42, 1)],
        [round(x + size * 0.50, 1), round(y + size * 0.58, 1)],
        [round(x + size * 0.36, 1), round(y + size * 0.76, 1)],
        [round(x + size * 0.64, 1), round(y + size * 0.76, 1)],
    ]
    return bbox, landmarks


class MockEngine:
    provider = "mock"

    def __init__(self, config: EngineConfig) -> None:
        self._config = config
        self._model = config.model
        self._model_family = config.model_family
        self._engine_version = config.engine_version
        self._dim = config.dim
        self._liveness_threshold = config.liveness_threshold
        self._delay_ms = config.mock_delay_ms

    def analyze(
        self,
        *,
        image: bytes,
        mime: str,
        purpose: str,
        want: tuple[str, ...],
    ) -> dict[str, Any]:
        # mime/purpose 由 HTTP 层校验；mock 的确定性只依赖图像字节。
        _ = (mime, purpose)

        started = time.perf_counter()
        if self._delay_ms:
            time.sleep(self._delay_ms / 1000.0)

        seed = _seed(image)
        embedding = _embedding(seed, self._dim)
        liveness = _liveness(seed, image, self._liveness_threshold)
        quality = _quality(seed, image)
        bbox, landmarks = _layout(seed, int(quality["size"]))

        requested = want or _ALL_WANT
        result: dict[str, Any] = {}
        if "embedding" in requested:
            result["embedding"] = embedding
        result["dim"] = self._dim
        result["model"] = self._model
        result["modelFamily"] = self._model_family
        result["engineVersion"] = self._engine_version
        if "liveness" in requested:
            result["liveness"] = liveness
        if "quality" in requested:
            result["quality"] = quality
        if "landmarks" in requested:
            result["bbox"] = bbox
            result["landmarks5"] = landmarks
        result["elapsedMs"] = int(round((time.perf_counter() - started) * 1000))
        return result

    def health(self) -> dict[str, Any]:
        return {
            "ready": True,
            "provider": "mock",
            "mock": True,
            "model": self._model,
            "modelFamily": self._model_family,
            "engineVersion": self._engine_version,
            "dim": self._dim,
        }

    def close(self) -> None:
        # mock 没有需要释放的原生资源。
        return None
