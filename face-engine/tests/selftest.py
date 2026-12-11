#!/usr/bin/env python3
"""face-engine 端口自测：固定使用 127.0.0.1:3299，避免和 3200 冲突。

运行：
    cd face-engine
    python3 tests/selftest.py

覆盖：/healthz、/v1/analyze 契约、确定性、401、413、mock 标记、日志不含图像/token。
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
PORT = 3299
TOKEN = "selftest-token-123456"


def make_jpeg(seed: str = "selftest", extra: bytes = b"") -> bytes:
    return (
        b"\xff\xd8\xff\xe0"
        + b"MOCKFACE:"
        + seed.encode("utf-8")
        + b"\n"
        + b"\x00" * 64
        + extra
    )


def http_json(
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    token: str | None = TOKEN,
) -> tuple[int, dict[str, str], Any]:
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
    headers: dict[str, str] = {}
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        raw = response.read()
        response_headers = {
            key.lower(): value for key, value in response.getheaders()
        }
        data = json.loads(raw.decode("utf-8")) if raw else None
        return response.status, response_headers, data
    finally:
        conn.close()


def oversized_body_status() -> int:
    """只发超过 2MB 的 Content-Length，不真的发送 2MB 数据。"""
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
    try:
        conn.putrequest("POST", "/v1/analyze")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Authorization", f"Bearer {TOKEN}")
        conn.putheader("Content-Length", str(2 * 1024 * 1024 + 1))
        conn.endheaders()
        response = conn.getresponse()
        response.read()
        return response.status
    finally:
        conn.close()


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.2)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def wait_health(proc: subprocess.Popen[str]) -> dict[str, Any]:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"face-engine 提前退出，退出码 {proc.returncode}")
        try:
            status, _, data = http_json("GET", "/healthz", token=None)
            if status == 200:
                return data
        except OSError:
            pass
        time.sleep(0.1)
    raise RuntimeError("等待 /healthz 超时")


def main() -> int:
    if port_in_use(PORT):
        print(f"[FAIL] 127.0.0.1:{PORT} 已被占用，请换端口或先停止旧进程")
        return 1

    env = os.environ.copy()
    env.update(
        {
            "FACE_ENGINE_PROVIDER": "mock",
            "FACE_ENGINE_HOST": "127.0.0.1",
            "FACE_ENGINE_PORT": str(PORT),
            "FACE_ENGINE_TOKEN": TOKEN,
            "FACE_ENGINE_WORKERS": "2",
            "FACE_ENGINE_QUEUE": "4",
            "FACE_ENGINE_TIMEOUT_MS": "1500",
            "FACE_ENGINE_LOG_LEVEL": "info",
        }
    )

    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "main.py")],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    checks = 0
    logs = ""
    try:
        health = wait_health(proc)
        assert health["status"] == "ok", health
        assert health["provider"] == "mock", health
        assert health["dim"] == 1024, health
        assert health["limits"]["maxBodyBytes"] == 2 * 1024 * 1024, health
        checks += 1
        print(
            "[ok] GET /healthz 200 "
            f"status={health['status']} provider={health['provider']} "
            f"dim={health['dim']} queueDepth={health['queueDepth']}"
        )

        image = make_jpeg("selftest")
        payload = {
            "image": base64.b64encode(image).decode("ascii"),
            "mime": "image/jpeg",
            "purpose": "verify",
            "want": ["embedding", "liveness", "quality", "landmarks"],
        }
        status, headers, first = http_json(
            "POST", "/v1/analyze", payload=payload
        )
        assert status == 200, (status, first)
        assert len(first["embedding"]) == 1024, first
        assert first["dim"] == 1024, first
        assert first["model"], first
        assert first["modelFamily"] == "mock", first
        assert first["engineVersion"].startswith("mock"), first
        assert set(first["liveness"]) == {
            "passed",
            "real",
            "spoof",
            "fuzzy",
            "score",
        }, first
        assert set(first["quality"]) == {
            "passed",
            "score",
            "blur",
            "yaw",
            "pitch",
            "roll",
            "size",
        }, first
        assert first["liveness"]["passed"] is True, first
        assert first["quality"]["passed"] is True, first
        assert isinstance(first["elapsedMs"], int), first
        assert headers.get("x-request-id"), headers
        checks += 1
        print(
            "[ok] POST /v1/analyze 200 "
            f"embedding={len(first['embedding'])} model={first['model']} "
            f"liveness={first['liveness']['passed']} "
            f"quality={first['quality']['passed']} elapsedMs={first['elapsedMs']}"
        )

        _, _, second = http_json("POST", "/v1/analyze", payload=payload)
        assert first["embedding"] == second["embedding"], "embedding 不确定"
        assert first["liveness"] == second["liveness"], "liveness 不确定"
        assert first["quality"] == second["quality"], "quality 不确定"
        checks += 1
        print("[ok] 同一图像两次分析结果确定（embedding/liveness/quality 一致）")

        status, _, error = http_json(
            "POST", "/v1/analyze", payload=payload, token=None
        )
        assert status == 401, (status, error)
        assert error["error"] == "unauthorized", error
        checks += 1
        print("[ok] 缺少 token 返回 401")

        status = oversized_body_status()
        assert status == 413, status
        checks += 1
        print("[ok] body 超过 2MB 返回 413")

        no_live = dict(payload)
        no_live["image"] = base64.b64encode(
            make_jpeg("selftest-nolive", extra=b"NOLIVE")
        ).decode("ascii")
        _, _, no_live_data = http_json(
            "POST", "/v1/analyze", payload=no_live
        )
        assert no_live_data["liveness"]["passed"] is False, no_live_data
        checks += 1
        print("[ok] NOLIVE 标记返回 liveness.passed=false")

        bad_quality = dict(payload)
        bad_quality["image"] = base64.b64encode(
            make_jpeg("selftest-bad-quality", extra=b"BADQUALITY")
        ).decode("ascii")
        _, _, bad_quality_data = http_json(
            "POST", "/v1/analyze", payload=bad_quality
        )
        assert bad_quality_data["quality"]["passed"] is False, bad_quality_data
        checks += 1
        print("[ok] BADQUALITY 标记返回 quality.passed=false")

        status, headers, _ = http_json("GET", "/v1/analyze")
        assert status == 405 and headers.get("allow") == "POST", (status, headers)
        checks += 1
        print("[ok] GET /v1/analyze 返回 405 + Allow: POST")

        status, _, _ = http_json("GET", "/nope")
        assert status == 404, status
        checks += 1
        print("[ok] 未知路径返回 404")
    except Exception as exc:
        print(f"[FAIL] {type(exc).__name__}: {exc}")
        return 1
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            stdout, stderr = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            stdout, stderr = proc.communicate()
        logs = (stdout or "") + (stderr or "")

    try:
        assert TOKEN not in logs, "日志泄露了 FACE_ENGINE_TOKEN"
        assert base64.b64encode(image).decode("ascii") not in logs, "日志泄露了图像"
        assert "MOCKFACE" not in logs, "日志包含图像标记"
        assert "selftest" not in logs, "日志包含 mock seed"
        assert "Traceback" not in logs, "日志包含未处理异常"
        checks += 1
        print("[ok] 日志不含 token/base64/图像标记/Traceback")
    except AssertionError as exc:
        print(f"[FAIL] {exc}")
        print("---- engine logs ----")
        print(logs[-4000:])
        return 1

    print(f"self-test passed: {checks} checks on 127.0.0.1:{PORT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
