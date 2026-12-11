"""face-engine 单元/协议测试（标准库 unittest，不引入 pytest）。

运行：
    cd face-engine
    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import base64
import dataclasses
import http.client
import io
import json
import math
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

# 允许从仓库根目录或 face-engine 目录运行。
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from face_engine.config import ConfigError, load_config  # noqa: E402
from face_engine.engine_factory import create_engine  # noqa: E402
from face_engine.errors import SeetaUnavailableError  # noqa: E402
from face_engine.log import JsonLogger  # noqa: E402
from face_engine.server import create_server, run  # noqa: E402

TOKEN = "unit-test-token-123"
DEFAULT_DIM = 1024


def env(**overrides: Any) -> dict[str, str]:
    values: dict[str, str] = {
        "FACE_ENGINE_PROVIDER": "mock",
        "FACE_ENGINE_HOST": "127.0.0.1",
        "FACE_ENGINE_PORT": "3200",
        "FACE_ENGINE_TOKEN": TOKEN,
        "FACE_ENGINE_WORKERS": "2",
        "FACE_ENGINE_QUEUE": "4",
        "FACE_ENGINE_TIMEOUT_MS": "1500",
        "FACE_ENGINE_LOG_LEVEL": "warning",
    }
    for key, value in overrides.items():
        values[key] = str(value)
    return values


def make_jpeg(seed: str = "demo", extra: bytes = b"") -> bytes:
    # mock 不真正解码图片；带合法 JPEG 魔数即可。extra 用于触发 mock 标记。
    return (
        b"\xff\xd8\xff\xe0"
        + b"MOCKFACE:"
        + seed.encode("utf-8")
        + b"\n"
        + b"\x00" * 64
        + extra
    )


def analyze_payload(
    image: bytes,
    *,
    want: list[str] | None = None,
    mime: str = "image/jpeg",
    purpose: str = "verify",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "image": base64.b64encode(image).decode("ascii"),
        "mime": mime,
        "purpose": purpose,
    }
    if want is not None:
        payload["want"] = want
    return payload


def http_json(
    port: int,
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    token: str | None = TOKEN,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], Any]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    request_headers = dict(headers or {})
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
    if token:
        request_headers.setdefault("Authorization", f"Bearer {token}")
    try:
        conn.request(method, path, body=body, headers=request_headers)
        response = conn.getresponse()
        raw = response.read()
        status_headers = {
            key.lower(): value for key, value in response.getheaders()
        }
        data = json.loads(raw.decode("utf-8")) if raw else None
        return response.status, status_headers, data
    finally:
        conn.close()


def raw_status(
    port: int,
    method: str,
    path: str,
    headers: dict[str, str],
    body: bytes = b"",
) -> tuple[int, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.putrequest(method, path)
        for key, value in headers.items():
            conn.putheader(key, value)
        conn.endheaders()
        if body:
            conn.send(body)
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


class RunningServer:
    def __init__(self, config: Any, logger: JsonLogger | None = None) -> None:
        self.server = create_server(config, logger=logger)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )

    def __enter__(self) -> "RunningServer":
        self.thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()
        self.server.pool.close(wait=True)
        self.server.engine.close()


def mock_config(**overrides: Any) -> Any:
    config = load_config(env(**overrides))
    # 单元测试用 0 让内核分配空闲端口，避免与 3200/3299 冲突。
    return dataclasses.replace(config, port=0)


class ConfigTests(unittest.TestCase):
    def test_mock_defaults(self) -> None:
        config = load_config(env())
        self.assertEqual(config.provider, "mock")
        self.assertEqual(config.host, "127.0.0.1")
        self.assertEqual(config.port, 3200)
        self.assertEqual(config.dim, DEFAULT_DIM)
        self.assertEqual(config.max_body_bytes, 2 * 1024 * 1024)
        self.assertEqual(config.model, "mock-seetaface6-resnet50-1024")
        self.assertEqual(config.model_family, "mock")
        self.assertTrue(config.engine_version.startswith("mock"))
        self.assertEqual(config.workers, 2)
        self.assertEqual(config.queue_size, 4)
        self.assertTrue(any("mock" in item for item in config.warnings))

    def test_queue_defaults_to_twice_workers(self) -> None:
        config = load_config(
            env(FACE_ENGINE_WORKERS="3", FACE_ENGINE_QUEUE="")
        )
        self.assertEqual(config.queue_size, 6)

    def test_non_loopback_requires_token(self) -> None:
        with self.assertRaises(ConfigError):
            load_config(
                env(FACE_ENGINE_HOST="0.0.0.0", FACE_ENGINE_TOKEN="")
            )
        config = load_config(
            env(FACE_ENGINE_HOST="0.0.0.0", FACE_ENGINE_TOKEN="x" * 20)
        )
        self.assertEqual(config.host, "0.0.0.0")

    def test_body_limit_cannot_exceed_2mb(self) -> None:
        with self.assertRaises(ConfigError):
            load_config(
                env(FACE_ENGINE_MAX_BODY_BYTES=str(2 * 1024 * 1024 + 1))
            )

    def test_dim_is_fixed_to_resnet50_1024(self) -> None:
        with self.assertRaises(ConfigError):
            load_config(env(FACE_ENGINE_DIM="512"))

    def test_unknown_provider_rejected(self) -> None:
        with self.assertRaises(ConfigError):
            load_config(env(FACE_ENGINE_PROVIDER="arcface"))

    def test_invalid_worker_count_rejected(self) -> None:
        with self.assertRaises(ConfigError):
            load_config(env(FACE_ENGINE_WORKERS="0"))


class SeetaStartupFailureTests(unittest.TestCase):
    def test_missing_seeta_fails_explicitly_without_mock_fallback(self) -> None:
        config = load_config(
            env(
                FACE_ENGINE_PROVIDER="seeta",
                FACE_ENGINE_SEETA_LIB_DIR="/nonexistent/seeta/lib",
                FACE_ENGINE_SEETA_MODEL_DIR="/nonexistent/seeta/models",
            )
        )
        with self.assertRaises(SeetaUnavailableError) as caught:
            create_engine(config)
        message = str(caught.exception)
        self.assertIn("未安装", message)
        self.assertIn("不会回退到 mock", message)

    def test_run_returns_nonzero_and_logs_reason(self) -> None:
        stream = io.StringIO()
        logger = JsonLogger("error", stream=stream, error_stream=stream)
        config = load_config(
            env(
                FACE_ENGINE_PROVIDER="seeta",
                FACE_ENGINE_SEETA_LIB_DIR="/nonexistent/seeta/lib",
                FACE_ENGINE_SEETA_MODEL_DIR="/nonexistent/seeta/models",
            )
        )
        self.assertEqual(run(config, logger), 2)
        logs = stream.getvalue()
        self.assertIn("不会回退到 mock", logs)
        self.assertIn("engine.startup.failed", logs)

    def test_incomplete_install_still_fails_explicitly(self) -> None:
        with tempfile.TemporaryDirectory() as lib_dir:
            with tempfile.TemporaryDirectory() as model_dir:
                (Path(lib_dir) / "libseetaface_detector.so").write_bytes(b"")
                for name in (
                    "face_detector.csta",
                    "face_landmarker_pts5.csta",
                    "face_recognizer.csta",
                    "fas_first.csta",
                    "fas_second.csta",
                    "quality_lbn.csta",
                ):
                    (Path(model_dir) / name).write_bytes(b"")
                config = load_config(
                    env(
                        FACE_ENGINE_PROVIDER="seeta",
                        FACE_ENGINE_SEETA_LIB_DIR=lib_dir,
                        FACE_ENGINE_SEETA_MODEL_DIR=model_dir,
                    )
                )
                with self.assertRaises(SeetaUnavailableError) as caught:
                    create_engine(config)
                self.assertIn("不会回退到 mock", str(caught.exception))


class MockProtocolTests(unittest.TestCase):
    def test_healthz(self) -> None:
        with RunningServer(mock_config()) as server:
            status, headers, data = http_json(
                server.port, "GET", "/healthz", token=None
            )
        self.assertEqual(status, 200)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["service"], "face-engine")
        self.assertEqual(data["provider"], "mock")
        self.assertTrue(data["ready"])
        self.assertEqual(data["dim"], DEFAULT_DIM)
        self.assertEqual(data["limits"]["maxBodyBytes"], 2 * 1024 * 1024)
        self.assertIn("queueDepth", data)
        self.assertTrue(headers.get("x-request-id"))

    def test_analyze_contract_and_determinism(self) -> None:
        image = make_jpeg("contract")
        payload = analyze_payload(
            image, want=["embedding", "liveness", "quality", "landmarks"]
        )
        with RunningServer(mock_config()) as server:
            status1, _, first = http_json(
                server.port, "POST", "/v1/analyze", payload=payload
            )
            status2, _, second = http_json(
                server.port, "POST", "/v1/analyze", payload=payload
            )

        self.assertEqual(status1, 200)
        self.assertEqual(status2, 200)
        self.assertEqual(first["dim"], DEFAULT_DIM)
        self.assertEqual(first["model"], "mock-seetaface6-resnet50-1024")
        self.assertEqual(first["modelFamily"], "mock")
        self.assertTrue(first["engineVersion"].startswith("mock"))
        self.assertEqual(len(first["embedding"]), DEFAULT_DIM)
        self.assertTrue(all(isinstance(value, float) for value in first["embedding"]))
        norm = math.sqrt(sum(value * value for value in first["embedding"]))
        self.assertAlmostEqual(norm, 1.0, places=4)

        liveness = first["liveness"]
        self.assertEqual(
            set(liveness), {"passed", "real", "spoof", "fuzzy", "score"}
        )
        self.assertIs(liveness["passed"], True)
        quality = first["quality"]
        self.assertEqual(
            set(quality),
            {"passed", "score", "blur", "yaw", "pitch", "roll", "size"},
        )
        self.assertIs(quality["passed"], True)
        self.assertIsInstance(quality["size"], int)
        self.assertEqual(len(first["bbox"]), 4)
        self.assertEqual(len(first["landmarks5"]), 5)
        self.assertIsInstance(first["elapsedMs"], int)

        self.assertEqual(first["embedding"], second["embedding"])
        self.assertEqual(first["liveness"], second["liveness"])
        self.assertEqual(first["quality"], second["quality"])
        self.assertEqual(first["bbox"], second["bbox"])
        self.assertEqual(first["landmarks5"], second["landmarks5"])

    def test_mock_markers(self) -> None:
        with RunningServer(mock_config()) as server:
            _, _, no_live = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(
                    make_jpeg("nolive", extra=b"NOLIVE"),
                    want=["liveness", "quality"],
                ),
            )
            _, _, fuzzy = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(
                    make_jpeg("fuzzy", extra=b"FUZZY"),
                    want=["liveness", "quality"],
                ),
            )
            _, _, bad_quality = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(
                    make_jpeg("bad-quality", extra=b"BADQUALITY"),
                    want=["liveness", "quality"],
                ),
            )

        self.assertIs(no_live["liveness"]["passed"], False)
        self.assertGreater(no_live["liveness"]["spoof"], no_live["liveness"]["real"])
        self.assertIs(fuzzy["liveness"]["passed"], False)
        self.assertGreaterEqual(fuzzy["liveness"]["fuzzy"], 0.5)
        self.assertIs(bad_quality["quality"]["passed"], False)
        self.assertGreater(bad_quality["quality"]["blur"], 0.5)
        self.assertIs(bad_quality["liveness"]["passed"], True)

    def test_want_controls_optional_fields(self) -> None:
        payload = analyze_payload(make_jpeg("want"), want=["embedding"])
        with RunningServer(mock_config()) as server:
            status, _, data = http_json(
                server.port, "POST", "/v1/analyze", payload=payload
            )
        self.assertEqual(status, 200)
        self.assertIn("embedding", data)
        for key in ("liveness", "quality", "bbox", "landmarks5"):
            self.assertNotIn(key, data)

        payload = analyze_payload(make_jpeg("want"), want=["landmarks"])
        with RunningServer(mock_config()) as server:
            status, _, data = http_json(
                server.port, "POST", "/v1/analyze", payload=payload
            )
        self.assertEqual(status, 200)
        self.assertNotIn("embedding", data)
        self.assertIn("bbox", data)
        self.assertIn("landmarks5", data)

        payload = analyze_payload(make_jpeg("want"), want=[])
        with RunningServer(mock_config()) as server:
            status, _, data = http_json(
                server.port, "POST", "/v1/analyze", payload=payload
            )
        self.assertEqual(status, 200)
        self.assertIn("embedding", data)

    def test_auth(self) -> None:
        payload = analyze_payload(make_jpeg("auth"))
        with RunningServer(mock_config()) as server:
            status, headers, data = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=payload,
                token=None,
            )
            self.assertEqual(status, 401)
            self.assertEqual(data["error"], "unauthorized")
            self.assertEqual(headers.get("www-authenticate"), "Bearer")

            status, _, data = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=payload,
                token="wrong-token",
            )
            self.assertEqual(status, 401)

            status, _, _ = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=payload,
                token=TOKEN,
            )
            self.assertEqual(status, 200)

    def test_request_validation(self) -> None:
        payload = analyze_payload(make_jpeg("validation"))
        with RunningServer(mock_config()) as server:
            status, headers, data = http_json(
                server.port, "GET", "/v1/analyze"
            )
            self.assertEqual(status, 405)
            self.assertEqual(headers.get("allow"), "POST")
            self.assertEqual(data["error"], "method_not_allowed")

            status, _, data = http_json(server.port, "GET", "/nope")
            self.assertEqual(status, 404)
            self.assertEqual(data["error"], "not_found")

            status, _, data = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload={"image": "x"},
                headers={"Content-Type": "text/plain"},
            )
            self.assertEqual(status, 415)

            status, _ = raw_status(
                server.port,
                "POST",
                "/v1/analyze",
                {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {TOKEN}",
                    "Content-Length": "1",
                },
                body=b"{",
            )
            self.assertEqual(status, 400)

            bad = dict(payload)
            bad.pop("image")
            status, _, data = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)
            self.assertEqual(data["error"], "bad_request")

            bad = dict(payload)
            bad["image"] = "data:image/jpeg;base64," + bad["image"]
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)

            bad = dict(payload)
            bad["image"] = "@@@not-base64@@@"
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)

            bad = dict(payload)
            bad["mime"] = "image/png"
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)

            bad = dict(payload)
            bad["mime"] = "image/gif"
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 415)

            bad = dict(payload)
            bad["purpose"] = "unknown"
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)

            bad = dict(payload)
            bad["want"] = ["embedding", "unknown"]
            status, _, _ = http_json(
                server.port, "POST", "/v1/analyze", payload=bad
            )
            self.assertEqual(status, 400)

            status, _ = raw_status(
                server.port,
                "POST",
                "/v1/analyze",
                {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {TOKEN}",
                    "Content-Length": str(2 * 1024 * 1024 + 1),
                },
            )
            self.assertEqual(status, 413)

            status, _ = raw_status(
                server.port,
                "POST",
                "/v1/analyze",
                {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {TOKEN}",
                    "Transfer-Encoding": "chunked",
                },
            )
            self.assertEqual(status, 411)

    def test_logs_do_not_contain_image_or_token(self) -> None:
        stream = io.StringIO()
        logger = JsonLogger("debug", stream=stream, error_stream=stream)
        image = make_jpeg("very-secret-seed")
        image_b64 = base64.b64encode(image).decode("ascii")
        with RunningServer(mock_config(), logger=logger) as server:
            status, _, _ = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(image),
            )
        self.assertEqual(status, 200)
        logs = stream.getvalue()
        self.assertNotIn(TOKEN, logs)
        self.assertNotIn("very-secret-seed", logs)
        self.assertNotIn(image_b64, logs)
        self.assertNotIn('"embedding"', logs)
        self.assertNotIn("MOCKFACE", logs)

    def test_timeout_returns_503(self) -> None:
        config = mock_config(
            FACE_ENGINE_TIMEOUT_MS="100",
            FACE_ENGINE_MOCK_DELAY_MS="500",
            FACE_ENGINE_WORKERS="1",
            FACE_ENGINE_QUEUE="1",
        )
        with RunningServer(config) as server:
            status, headers, data = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(make_jpeg("timeout")),
            )
        self.assertEqual(status, 503)
        self.assertEqual(data["error"], "engine_timeout")
        self.assertEqual(headers.get("retry-after"), "1")

    def test_queue_full_returns_503_fast(self) -> None:
        config = mock_config(
            FACE_ENGINE_TIMEOUT_MS="2000",
            FACE_ENGINE_MOCK_DELAY_MS="500",
            FACE_ENGINE_WORKERS="1",
            FACE_ENGINE_QUEUE="0",
        )
        first_result: dict[str, Any] = {}

        def first_request() -> None:
            first_result["value"] = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(make_jpeg("overload-first")),
            )

        with RunningServer(config) as server:
            thread = threading.Thread(target=first_request)
            thread.start()
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                if server.server.pool.stats()["active"] >= 1:
                    break
                time.sleep(0.01)

            status, headers, data = http_json(
                server.port,
                "POST",
                "/v1/analyze",
                payload=analyze_payload(make_jpeg("overload-second")),
            )
            thread.join(timeout=5)

        self.assertEqual(status, 503)
        self.assertEqual(data["error"], "engine_overloaded")
        self.assertEqual(headers.get("retry-after"), "1")
        self.assertFalse(thread.is_alive())
        self.assertEqual(first_result["value"][0], 200)


if __name__ == "__main__":
    unittest.main()
