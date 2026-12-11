"""真实 SeetaFace6 集成测试（不会用 mock 顶替）。

依赖本机（或 CI）提供的真实库/模型/图片：
- SEETA_LIB_DIR     默认 /tmp/seeta-py/seetaface/lib/ubuntu
- SEETA_MODEL_DIR   默认 /tmp/seeta-py/seetaface/model
- SEETA_TEST_IMAGE  默认 /tmp/seeta-py/asserts/1.jpg
- SEETA_CROP1_IMAGE 默认 /tmp/seeta-py/asserts/crop1.jpg（同人裁剪，用于余弦）
- SEETA_CROP2_IMAGE 默认 /tmp/seeta-py/asserts/crop2.jpg（攻击样本，liveness=1）
- SEETA_OTHER_IMAGE 默认 /tmp/seeta-py/asserts/2.jpg（不同人）

缺少库/模型/图片时明确 skip，不会 mock 通过。

运行：
    cd face-engine
    python3 -m unittest tests.test_seeta_real -v
"""

from __future__ import annotations

import base64
import dataclasses
import http.client
import importlib.util
import json
import math
import os
import sys
import threading
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from face_engine.config import load_config  # noqa: E402
from face_engine.server import create_server  # noqa: E402

LIB_DIR = Path(
    os.environ.get("SEETA_LIB_DIR", "/tmp/seeta-py/seetaface/lib/ubuntu")
)
MODEL_DIR = Path(
    os.environ.get("SEETA_MODEL_DIR", "/tmp/seeta-py/seetaface/model")
)
ASSERTS = Path(os.environ.get("SEETA_ASSERTS_DIR", "/tmp/seeta-py/asserts"))
IMAGE = Path(os.environ.get("SEETA_TEST_IMAGE", ASSERTS / "1.jpg"))
CROP1 = Path(os.environ.get("SEETA_CROP1_IMAGE", ASSERTS / "crop1.jpg"))
CROP2 = Path(os.environ.get("SEETA_CROP2_IMAGE", ASSERTS / "crop2.jpg"))
OTHER = Path(os.environ.get("SEETA_OTHER_IMAGE", ASSERTS / "2.jpg"))
TOKEN = "seeta-real-test-token-123456"


def _env() -> dict[str, str]:
    return {
        "FACE_ENGINE_PROVIDER": "seeta",
        "FACE_ENGINE_HOST": "127.0.0.1",
        "FACE_ENGINE_PORT": "3200",
        "FACE_ENGINE_TOKEN": TOKEN,
        "FACE_ENGINE_WORKERS": "1",
        "FACE_ENGINE_QUEUE": "2",
        "FACE_ENGINE_TIMEOUT_MS": "10000",
        "FACE_ENGINE_LOG_LEVEL": "error",
        "FACE_ENGINE_SEETA_LIB_DIR": str(LIB_DIR),
        "FACE_ENGINE_SEETA_MODEL_DIR": str(MODEL_DIR),
        "FACE_ENGINE_MODEL": "seetaface6-resnet50-1024",
        "FACE_ENGINE_MODEL_FAMILY": "seetaface6",
        "FACE_ENGINE_VERSION": "6.1.0",
    }


def _http_json(
    port: int,
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    token: str | None = TOKEN,
) -> tuple[int, dict[str, str], Any]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    headers: dict[str, str] = {}
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        raw = response.read()
        response_headers = {
            key.lower(): value for key, value in response.getheaders()
        }
        data = json.loads(raw.decode("utf-8")) if raw else None
        return response.status, response_headers, data
    finally:
        connection.close()


def _mime_of(image: bytes) -> str:
    if image.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if image.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(image) >= 12 and image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        return "image/webp"
    raise AssertionError("测试图片不是 JPEG/PNG/WebP")


def _analyze(port: int, image: bytes) -> dict[str, Any]:
    payload = {
        "image": base64.b64encode(image).decode("ascii"),
        "mime": _mime_of(image),
        "purpose": "verify",
        "want": ["embedding", "liveness", "quality", "landmarks"],
    }
    status, _, data = _http_json(port, "POST", "/v1/analyze", payload=payload)
    if status != 200:
        raise AssertionError(f"/v1/analyze 返回 {status}: {data}")
    return data


def _cosine(left: list[float], right: list[float]) -> float:
    dot = sum(a * b for a, b in zip(left, right, strict=True))
    left_norm = math.sqrt(sum(a * a for a in left))
    right_norm = math.sqrt(sum(b * b for b in right))
    return dot / (left_norm * right_norm)


class RealSeetaServer:
    def __init__(self) -> None:
        config = dataclasses.replace(load_config(_env()), port=0)
        self.server = create_server(config)
        self.port = int(self.server.server_address[1])
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )

    def __enter__(self) -> "RealSeetaServer":
        self.thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.server.shutdown()
        self.thread.join(timeout=10)
        self.server.server_close()
        self.server.pool.close(wait=True)
        self.server.engine.close()


class RealSeetaTests(unittest.TestCase):
    server: RealSeetaServer

    @classmethod
    def setUpClass(cls) -> None:
        if importlib.util.find_spec("cv2") is None or importlib.util.find_spec("numpy") is None:
            raise unittest.SkipTest(
                "缺少 numpy/opencv-python-headless；真实 Seeta 测试不会用 mock 通过"
            )
        missing = [
            str(path)
            for path in (LIB_DIR, MODEL_DIR, IMAGE, CROP1, CROP2, OTHER)
            if not path.exists()
        ]
        if missing:
            raise unittest.SkipTest(
                "缺少真实 Seeta 资产，跳过（不会用 mock 通过）：" + "、".join(missing)
            )
        cls.server = RealSeetaServer()
        cls.server.__enter__()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.__exit__(None, None, None)

    def test_healthz_reports_real_engine(self) -> None:
        status, _, data = _http_json(self.server.port, "GET", "/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["provider"], "seeta")
        self.assertFalse(data["mock"])
        self.assertEqual(data["modelFamily"], "seetaface6")
        self.assertEqual(data["dim"], 1024)
        self.assertTrue(data["ready"])

    def test_real_face_contract(self) -> None:
        data = _analyze(self.server.port, IMAGE.read_bytes())
        self.assertEqual(data["dim"], 1024)
        self.assertEqual(len(data["embedding"]), 1024)
        self.assertEqual(data["model"], "seetaface6-resnet50-1024")
        self.assertEqual(data["modelFamily"], "seetaface6")
        self.assertEqual(data["engineVersion"], "6.1.0")
        self.assertIs(data["liveness"]["passed"], True)
        self.assertEqual(data["liveness"]["real"], 1.0)
        self.assertEqual(data["liveness"]["spoof"], 0.0)
        self.assertIs(data["quality"]["passed"], True)
        self.assertGreater(data["quality"]["size"], 0)
        self.assertIsNone(data["quality"]["yaw"])
        self.assertIsNone(data["quality"]["pitch"])
        self.assertIsNone(data["quality"]["roll"])
        self.assertEqual(len(data["bbox"]), 4)
        self.assertEqual(len(data["landmarks5"]), 5)
        self.assertIsInstance(data["elapsedMs"], int)
        norm = math.sqrt(sum(value * value for value in data["embedding"]))
        self.assertAlmostEqual(norm, 1.0, places=4)

    def test_attack_image_liveness_rejected(self) -> None:
        data = _analyze(self.server.port, CROP2.read_bytes())
        self.assertIs(data["liveness"]["passed"], False)
        # 参考验证结果：crop2 为攻击样本，Predict 返回 1。
        self.assertGreater(data["liveness"]["spoof"], 0.5)

    def test_same_person_and_different_person_cosine(self) -> None:
        one = _analyze(self.server.port, IMAGE.read_bytes())
        crop1 = _analyze(self.server.port, CROP1.read_bytes())
        other = _analyze(self.server.port, OTHER.read_bytes())

        same = _cosine(one["embedding"], crop1["embedding"])
        different = _cosine(one["embedding"], other["embedding"])
        # 参考结果：1.jpg vs crop1.jpg ≈ 0.9949；1.jpg vs 2.jpg ≈ 0.7223。
        self.assertGreater(same, 0.95, f"同人余弦过低：{same}")
        self.assertLess(different, 0.90, f"不同人余弦过高：{different}")


if __name__ == "__main__":
    unittest.main()
