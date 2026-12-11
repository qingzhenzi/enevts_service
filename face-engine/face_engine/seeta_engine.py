"""SeetaFace6 真实适配层。

通过 ctypes 直接调用预编译的 ``libFaceAPI.so``（不依赖外部 seetaface pip 包），
自己定义 C 结构体和函数签名：

- ``InitEngine(FACE_DETECT | FACERECOGNITION | LIVENESS | LANDMARKER5)``
- ``Detect`` → 最大人脸
- ``mark5`` → 5 点
- ``Predict`` → RGB 静默活体（0 真 / 1 假 / 2 无法判断）
- ``Extract`` → ResNet50 1024 维特征

注意事项：
- libFaceAPI 依赖 cwd 下的 ``seetaface/model/*.csta``。启动时创建 runtime 目录，
  建立 ``seetaface/model`` 和 ``model`` symlink，然后**只 chdir 一次**；之后所有
  线程都不再 chdir。
- 原生库是全局单例，AnalysisPool 可能多线程调用；本类用一把锁串行化原生调用。
- 任何加载/初始化/推理失败都明确抛错，**绝不回退 mock**。
"""

from __future__ import annotations

import ctypes
import math
import os
import platform
import shutil
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from .config import EngineConfig
from .errors import EngineError, SeetaUnavailableError

# 与参考封装一致，但由本适配层自行定义，避免依赖外部 seetaface 包。
FACE_DETECT = 0x00000001
FACERECOGNITION = 0x00000004
LIVENESS = 0x00000008
LANDMARKER5 = 0x00000010
_INIT_MASK = FACE_DETECT | FACERECOGNITION | LIVENESS | LANDMARKER5

_ALL_WANT = ("embedding", "liveness", "quality", "landmarks")
_MAX_PIXELS = 25_000_000  # 防止 2MB 压缩图解码成超大位图

_REQUIRED_MODELS = (
    "face_detector.csta",
    "face_recognizer.csta",
    "fas_first.csta",
    "fas_second.csta",
    "face_landmarker_pts5.csta",
)

# 同一进程只初始化一次 libFaceAPI 全局引擎。
_NATIVE_LOCK = threading.Lock()
_NATIVE_READY = False
_NATIVE_MODEL_DIR: str | None = None


class SeetaPointF(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class SeetaImageData(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int32),
        ("height", ctypes.c_int32),
        ("channels", ctypes.c_int32),
        ("data", ctypes.POINTER(ctypes.c_ubyte)),
    ]


class SeetaRect(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int32),
        ("y", ctypes.c_int32),
        ("width", ctypes.c_int32),
        ("height", ctypes.c_int32),
    ]


class SeetaFaceInfo(ctypes.Structure):
    _fields_ = [("pos", SeetaRect), ("score", ctypes.c_float)]


class SeetaFaceInfoArray(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.POINTER(SeetaFaceInfo)),
        ("size", ctypes.c_int32),
    ]


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


def _cpu_has_avx2() -> bool | None:
    """返回 None 表示无法判断（非 Linux / 没有 /proc/cpuinfo）。"""
    try:
        text = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    for line in text.splitlines():
        if line.lower().startswith("flags"):
            flags = line.split(":", 1)[1].split() if ":" in line else []
            return "avx2" in flags
    return None


class SeetaEngine:
    provider = "seeta"

    def __init__(self, config: EngineConfig) -> None:
        self._config = config
        self._lib_dir = Path(config.seeta_lib_dir)
        self._model_dir = Path(config.seeta_model_dir)
        self._runtime_dir: Path | None = None
        self._owns_runtime = False
        self._old_cwd: Path | None = None
        self._dll: Any = None
        self._cv2: Any = None
        self._np: Any = None
        self._lock = threading.RLock()
        self._ready = False

        self._validate_paths()
        self._import_imaging()
        self._load_native()
        self._prepare_runtime()
        try:
            self._init_engine()
        except BaseException:
            self._cleanup_runtime()
            raise
        self._ready = True

    # ---- 启动校验/加载 ----------------------------------------------------

    def _validate_paths(self) -> None:
        problems: list[str] = []

        machine = platform.machine().lower()
        if machine not in ("x86_64", "amd64"):
            problems.append(
                f"当前预编译库只支持 x86_64，检测到 {platform.machine()}；"
                "ARM 需要自行交叉编译 SeetaFace6"
            )

        if not self._lib_dir.is_dir():
            problems.append(f"动态库目录不存在：{self._lib_dir}")
        else:
            if not (self._lib_dir / "libFaceAPI.so").is_file():
                problems.append("缺少 libFaceAPI.so")
            if not (self._lib_dir / "libtennis_haswell.so").is_file():
                problems.append(
                    "缺少 libtennis_haswell.so（libFaceAPI 的 CPU 优化依赖）"
                )
            if not (self._lib_dir / "libtennis.so").is_file():
                problems.append("缺少 libtennis.so（Seeta 模块依赖）")
            for pattern in (
                "libSeetaAuthorize*.so",
                "libSeetaFaceDetector*.so",
                "libSeetaFaceLandmarker*.so",
                "libSeetaFaceRecognizer*.so",
                "libSeetaFaceAntiSpoofing*.so",
            ):
                if not any(self._lib_dir.glob(pattern)):
                    problems.append(f"缺少动态库：{pattern}")

        if not self._model_dir.is_dir():
            problems.append(f"模型目录不存在：{self._model_dir}")
        else:
            for name in _REQUIRED_MODELS:
                path = self._model_dir / name
                if not path.is_file():
                    problems.append(f"缺少模型：{name}")
                elif path.stat().st_size <= 0:
                    problems.append(f"模型文件为空：{name}")

        # libtennis_haswell 使用 AVX2；无 AVX2 的 CPU 会在推理时 SIGILL。
        if machine in ("x86_64", "amd64") and (self._lib_dir / "libtennis_haswell.so").is_file():
            has_avx2 = _cpu_has_avx2()
            if has_avx2 is False:
                problems.append(
                    "CPU 缺少 AVX2，libtennis_haswell.so 无法运行；"
                    "请换用与目标 CPU 匹配的 SeetaFace6/tennis 构建"
                )

        if problems:
            raise SeetaUnavailableError(
                "SeetaFace6 未安装或安装不完整（"
                + "；".join(problems)
                + "）。请按 face-engine/README.md 的“真实引擎”章节准备库/模型，"
                "设置 FACE_ENGINE_SEETA_LIB_DIR / FACE_ENGINE_SEETA_MODEL_DIR；"
                "本引擎不会回退到 mock。"
            )

    def _import_imaging(self) -> None:
        try:
            import cv2  # type: ignore[import-not-found]
            import numpy as np  # type: ignore[import-not-found]
        except ImportError as exc:
            raise SeetaUnavailableError(
                "SeetaFace6 模式需要 numpy 和 opencv-python-headless："
                "请执行 pip install -r face-engine/requirements.txt；"
                "本引擎不会回退到 mock。"
            ) from exc
        self._cv2 = cv2
        self._np = np
        # 每个请求只解码一张图，避免 OpenCV 内部线程和 AnalysisPool 叠加。
        try:
            cv2.setNumThreads(1)
        except Exception:  # noqa: BLE001
            pass

    def _load_native(self) -> None:
        preload: list[Path] = [
            self._lib_dir / "libtennis_haswell.so",
            self._lib_dir / "libtennis.so",
        ]
        preload.extend(sorted(self._lib_dir.glob("libSeeta*.so")))
        remaining = []
        seen: set[str] = set()
        for path in preload:
            key = str(path.resolve())
            if key in seen or not path.is_file():
                continue
            seen.add(key)
            remaining.append(str(path.resolve()))

        errors: dict[str, OSError] = {}
        while remaining:
            progressed = False
            for path in list(remaining):
                try:
                    ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
                except OSError as exc:
                    errors[path] = exc
                    continue
                remaining.remove(path)
                progressed = True
            if not progressed:
                detail = "；".join(
                    f"{Path(path).name}: {errors[path]}"
                    for path in remaining
                    if path in errors
                )
                raise SeetaUnavailableError(
                    "SeetaFace6 动态库加载失败（"
                    + detail
                    + "）。请确认 LD_LIBRARY_PATH/依赖库完整；本引擎不会回退到 mock。"
                )

        lib_face = self._lib_dir / "libFaceAPI.so"
        try:
            self._dll = ctypes.CDLL(str(lib_face), mode=ctypes.RTLD_GLOBAL)
        except OSError as exc:
            raise SeetaUnavailableError(
                f"加载 {lib_face} 失败：{exc}。请确认 libtennis/Seeta 依赖库完整；"
                "本引擎不会回退到 mock。"
            ) from exc

        try:
            self._bind_functions()
        except (AttributeError, OSError) as exc:
            raise SeetaUnavailableError(
                f"libFaceAPI.so 缺少预期符号或签名不匹配：{exc}；"
                "请确认库版本与适配层一致；不会回退到 mock。"
            ) from exc

    def _bind_functions(self) -> None:
        dll = self._dll

        def bind(name: str, argtypes: list[Any], restype: Any) -> Any:
            fn = getattr(dll, name)
            fn.argtypes = argtypes
            fn.restype = restype
            return fn

        self._fn_init = bind("InitEngine", [ctypes.c_int32], ctypes.c_int32)
        self._fn_detect = bind(
            "Detect",
            [ctypes.POINTER(SeetaImageData)],
            SeetaFaceInfoArray,
        )
        self._fn_mark5 = bind(
            "mark5",
            [
                ctypes.POINTER(SeetaImageData),
                ctypes.POINTER(SeetaRect),
                ctypes.POINTER(SeetaPointF),
            ],
            ctypes.c_int32,
        )
        self._fn_predict = bind(
            "Predict",
            [
                ctypes.POINTER(SeetaImageData),
                ctypes.POINTER(SeetaRect),
                ctypes.POINTER(SeetaPointF),
            ],
            ctypes.c_int32,
        )
        self._fn_extract = bind(
            "Extract",
            [
                ctypes.POINTER(SeetaImageData),
                ctypes.POINTER(SeetaPointF),
                ctypes.POINTER(ctypes.c_float),
            ],
            ctypes.c_int32,
        )

    def _prepare_runtime(self) -> None:
        """创建含 seetaface/model 的 runtime 目录，并只 chdir 一次。"""
        model_dir = self._model_dir.resolve()
        try:
            if self._config.seeta_runtime_dir:
                runtime = Path(self._config.seeta_runtime_dir).expanduser().resolve()
                runtime.mkdir(parents=True, exist_ok=True)
                self._owns_runtime = False
            else:
                runtime = Path(tempfile.mkdtemp(prefix="face-engine-seeta-"))
                self._owns_runtime = True
        except OSError as exc:
            raise SeetaUnavailableError(
                f"创建 Seeta runtime 目录失败：{exc}。请设置可写的 "
                "FACE_ENGINE_SEETA_RUNTIME_DIR，或确保 /tmp 可写；不会回退到 mock。"
            ) from exc

        self._runtime_dir = runtime
        self._old_cwd = Path.cwd()
        try:
            # libFaceAPI 实际读取 seetaface/model/<file>；同时提供 model/ 兼容其他构建。
            for parent in (runtime / "seetaface", runtime):
                parent.mkdir(parents=True, exist_ok=True)
                self._ensure_model_link(parent / "model", model_dir)
            # 必须在启动阶段、线程池创建前 chdir；之后线程不再 chdir。
            os.chdir(runtime)
        except Exception as exc:  # noqa: BLE001
            self._cleanup_runtime()
            if isinstance(exc, SeetaUnavailableError):
                raise
            raise SeetaUnavailableError(
                f"准备 Seeta runtime 目录失败：{exc}；不会回退到 mock。"
            ) from exc

    def _ensure_model_link(self, link: Path, target: Path) -> None:
        if link.is_symlink():
            try:
                current = link.resolve(strict=True)
            except FileNotFoundError:
                current = None
            if current == target:
                return
            raise SeetaUnavailableError(
                f"{link} 已存在且不指向模型目录 {target}；请清理 runtime 目录"
            )
        if link.exists():
            if link.is_dir() and link.resolve() == target:
                return
            raise SeetaUnavailableError(
                f"{link} 已存在且不是指向 {target} 的 symlink；请清理 runtime 目录"
            )
        try:
            link.symlink_to(target, target_is_directory=True)
        except OSError as exc:
            raise SeetaUnavailableError(
                f"创建模型 symlink {link} -> {target} 失败：{exc}"
            ) from exc

    def _init_engine(self) -> None:
        global _NATIVE_READY, _NATIVE_MODEL_DIR
        model_dir = str(self._model_dir.resolve())
        with _NATIVE_LOCK:
            if _NATIVE_READY:
                if _NATIVE_MODEL_DIR != model_dir:
                    raise SeetaUnavailableError(
                        "同一进程只支持初始化一个 SeetaFace6 模型目录："
                        f"已加载 {_NATIVE_MODEL_DIR}，本次 {model_dir}"
                    )
                return
            try:
                code = int(self._fn_init(_INIT_MASK))
            except Exception as exc:  # noqa: BLE001
                raise SeetaUnavailableError(
                    f"SeetaFace6 InitEngine 调用失败：{exc}；不会回退到 mock。"
                ) from exc
            if code != 0:
                raise SeetaUnavailableError(
                    f"SeetaFace6 InitEngine 返回 {code}，模型/库可能不匹配；"
                    "不会回退到 mock。"
                )
            _NATIVE_READY = True
            _NATIVE_MODEL_DIR = model_dir

    def _cleanup_runtime(self) -> None:
        if self._old_cwd is not None:
            try:
                os.chdir(self._old_cwd)
            except OSError:
                pass
            self._old_cwd = None
        if self._owns_runtime and self._runtime_dir is not None:
            shutil.rmtree(self._runtime_dir, ignore_errors=True)
        self._runtime_dir = None

    # ---- 分析 -------------------------------------------------------------

    def analyze(
        self,
        *,
        image: bytes,
        mime: str,
        purpose: str,
        want: tuple[str, ...],
    ) -> dict[str, Any]:
        # mime/purpose 已由 HTTP 层校验；这里只做真实推理。
        _ = (mime, purpose)
        if not self._ready:
            raise EngineError("engine_unavailable", "SeetaFace6 引擎未就绪", 503)

        started = time.perf_counter()
        bgr = self._decode_image(image)
        requested = want or _ALL_WANT
        need_points = any(
            key in requested for key in ("liveness", "embedding", "landmarks")
        )

        with self._lock:
            if not self._ready:
                raise EngineError("engine_unavailable", "SeetaFace6 引擎未就绪", 503)

            faces = self._detect(bgr)
            if not faces:
                raise EngineError("no_face", "未检测到人脸，请重新采集", 422)
            face = max(
                faces,
                key=lambda item: int(item["width"]) * int(item["height"]),
            )
            rect = SeetaRect(
                int(face["x"]),
                int(face["y"]),
                int(face["width"]),
                int(face["height"]),
            )

            points: Any = None
            if need_points:
                points = self._mark5(bgr, rect)
                if points is None:
                    raise EngineError(
                        "no_face",
                        "人脸关键点检测失败，请重新采集",
                        422,
                    )

            liveness = (
                self._liveness(bgr, rect, points)
                if "liveness" in requested
                else None
            )
            embedding = (
                self._embedding(bgr, points)
                if "embedding" in requested
                else None
            )

        # 质量评估只依赖已解码图像和检测框，不占用原生引擎锁。
        quality = self._quality(bgr, face) if "quality" in requested else None

        result: dict[str, Any] = {}
        if embedding is not None:
            result["embedding"] = embedding
        result["dim"] = self._config.dim
        result["model"] = self._config.model
        result["modelFamily"] = self._config.model_family
        result["engineVersion"] = self._config.engine_version
        if liveness is not None:
            result["liveness"] = liveness
        if quality is not None:
            result["quality"] = quality
        if "landmarks" in requested and points is not None:
            result["bbox"] = [
                int(face["x"]),
                int(face["y"]),
                int(face["width"]),
                int(face["height"]),
            ]
            result["landmarks5"] = _points_to_list(points)
        result["elapsedMs"] = int(round((time.perf_counter() - started) * 1000))
        return result

    # ---- 图像/原生调用 ----------------------------------------------------

    def _decode_image(self, image: bytes) -> Any:
        np = self._np
        cv2 = self._cv2
        buffer = np.frombuffer(image, dtype=np.uint8)
        bgr = cv2.imdecode(buffer, cv2.IMREAD_COLOR)
        if bgr is None:
            raise EngineError("bad_image", "无法解码图片，请上传有效 JPEG/PNG/WebP", 400)
        if bgr.ndim != 3 or bgr.shape[2] != 3:
            raise EngineError("bad_image", "图片必须是三通道彩色图", 400)
        height, width = bgr.shape[:2]
        if height * width > _MAX_PIXELS:
            raise EngineError("payload_too_large", "图片像素过大", 413)
        return np.ascontiguousarray(bgr)

    def _image_data(self, bgr: Any) -> SeetaImageData:
        height, width, channels = bgr.shape
        return SeetaImageData(
            int(width),
            int(height),
            int(channels),
            bgr.ctypes.data_as(ctypes.POINTER(ctypes.c_ubyte)),
        )

    def _detect(self, bgr: Any) -> list[dict[str, Any]]:
        image_data = self._image_data(bgr)
        try:
            raw = self._fn_detect(ctypes.byref(image_data))
        except Exception as exc:  # noqa: BLE001
            raise EngineError("engine_failure", "SeetaFace6 人脸检测失败", 500) from exc

        count = int(raw.size)
        if count <= 0:
            return []
        if not raw.data:
            raise EngineError("engine_failure", "SeetaFace6 检测结果为空指针", 500)

        faces: list[dict[str, Any]] = []
        for index in range(count):
            item = raw.data[index]
            width = int(item.pos.width)
            height = int(item.pos.height)
            if width <= 0 or height <= 0:
                continue
            faces.append(
                {
                    "x": int(item.pos.x),
                    "y": int(item.pos.y),
                    "width": width,
                    "height": height,
                    "score": float(item.score),
                }
            )
        return faces

    def _mark5(self, bgr: Any, rect: SeetaRect) -> Any:
        image_data = self._image_data(bgr)
        points = (SeetaPointF * 5)()
        try:
            code = int(self._fn_mark5(ctypes.byref(image_data), ctypes.byref(rect), points))
        except Exception as exc:  # noqa: BLE001
            raise EngineError("engine_failure", "SeetaFace6 关键点检测失败", 500) from exc
        if code != 0:
            return None
        if all(abs(point.x) < 1e-9 and abs(point.y) < 1e-9 for point in points):
            return None
        return points

    def _liveness(self, bgr: Any, rect: SeetaRect, points: Any) -> dict[str, Any]:
        image_data = self._image_data(bgr)
        try:
            code = int(
                self._fn_predict(
                    ctypes.byref(image_data),
                    ctypes.byref(rect),
                    points,
                )
            )
        except Exception as exc:  # noqa: BLE001
            raise EngineError("engine_failure", "SeetaFace6 活体检测失败", 500) from exc

        if code == 0:
            return {"passed": True, "real": 1.0, "spoof": 0.0, "fuzzy": 0.0, "score": 1.0}
        if code == 1:
            return {"passed": False, "real": 0.0, "spoof": 1.0, "fuzzy": 0.0, "score": 0.0}
        if code == 2:
            return {"passed": False, "real": 0.0, "spoof": 0.0, "fuzzy": 1.0, "score": 0.0}
        raise EngineError("engine_failure", "SeetaFace6 活体检测返回未知状态", 500)

    def _embedding(self, bgr: Any, points: Any) -> list[float]:
        image_data = self._image_data(bgr)
        feature = (ctypes.c_float * self._config.dim)()
        try:
            code = int(
                self._fn_extract(
                    ctypes.byref(image_data),
                    points,
                    feature,
                )
            )
        except Exception as exc:  # noqa: BLE001
            raise EngineError("engine_failure", "SeetaFace6 特征提取失败", 500) from exc
        if code != 0:
            raise EngineError("engine_failure", "SeetaFace6 特征提取失败", 500)

        values = [float(feature[index]) for index in range(self._config.dim)]
        if any(not math.isfinite(value) for value in values):
            raise EngineError("engine_failure", "SeetaFace6 特征包含非法数值", 500)
        norm = math.sqrt(sum(value * value for value in values))
        if norm <= 0.0:
            raise EngineError("engine_failure", "SeetaFace6 特征向量为零", 500)
        # face-service 会再次 L2 归一化；这里先归一化便于跨请求比较。
        return [round(value / norm, 6) for value in values]

    def _quality(self, bgr: Any, face: dict[str, Any]) -> dict[str, Any]:
        cv2 = self._cv2
        height, width = bgr.shape[:2]
        x = max(0, int(face["x"]))
        y = max(0, int(face["y"]))
        right = min(width, x + int(face["width"]))
        bottom = min(height, y + int(face["height"]))
        size = int(min(int(face["width"]), int(face["height"])))

        lap_var = 0.0
        crop = bgr[y:bottom, x:right]
        if crop.size > 0:
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())

        # 真实可得信息：人脸短边像素 + 人脸区域 Laplacian 方差。
        # 未启用姿态模型，yaw/pitch/roll 明确为 null，不伪造角度。
        size_score = _clamp01((size - 60.0) / 140.0)
        sharp_score = _clamp01(lap_var / 300.0)
        score = round(0.5 * size_score + 0.5 * sharp_score, 4)
        blur = round(1.0 - sharp_score, 4)
        passed = size >= 80 and lap_var >= 40.0 and score >= 0.40
        return {
            "passed": passed,
            "score": score,
            "blur": blur,
            "yaw": None,
            "pitch": None,
            "roll": None,
            "size": size,
        }

    # ---- 健康/关闭 --------------------------------------------------------

    def health(self) -> dict[str, Any]:
        return {
            "ready": bool(self._ready),
            "provider": "seeta",
            "mock": False,
            "model": self._config.model,
            "modelFamily": self._config.model_family,
            "engineVersion": self._config.engine_version,
            "dim": self._config.dim,
        }

    def close(self) -> None:
        with self._lock:
            self._ready = False
            self._cleanup_runtime()
            self._dll = None


def _points_to_list(points: Any) -> list[list[float]]:
    return [[round(float(point.x), 1), round(float(point.y), 1)] for point in points]
