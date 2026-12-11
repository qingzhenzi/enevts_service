"""引擎错误类型。

HTTP 层只把 ``EngineError`` 映射成 JSON 错误；错误消息固定为中文，
不拼接图像、base64、embedding、票据等敏感内容。
"""

from __future__ import annotations


class EngineError(Exception):
    """可安全返回给调用方的引擎错误。"""

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 500,
        *,
        retry_after: int | None = None,
        allow: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.retry_after = retry_after
        self.allow = allow


class BadRequest(EngineError):
    def __init__(self, message: str) -> None:
        super().__init__("bad_request", message, 400)


class Unauthorized(EngineError):
    def __init__(self, message: str = "引擎鉴权失败") -> None:
        super().__init__("unauthorized", message, 401)


class NotFound(EngineError):
    def __init__(self, message: str = "接口不存在") -> None:
        super().__init__("not_found", message, 404)


class MethodNotAllowed(EngineError):
    def __init__(self, message: str, *, allow: str | None = None) -> None:
        super().__init__("method_not_allowed", message, 405, allow=allow)


class LengthRequired(EngineError):
    def __init__(self, message: str) -> None:
        super().__init__("length_required", message, 411)


class PayloadTooLarge(EngineError):
    def __init__(self, message: str) -> None:
        super().__init__("payload_too_large", message, 413)


class UnsupportedMediaType(EngineError):
    def __init__(self, message: str) -> None:
        super().__init__("unsupported_media_type", message, 415)


class Overloaded(EngineError):
    """有界队列已满：快速失败，不无限排队。"""

    def __init__(self) -> None:
        super().__init__(
            "engine_overloaded",
            "人脸引擎队列已满，请稍后重试",
            503,
            retry_after=1,
        )


class AnalyzeTimeout(EngineError):
    """分析超时：调用方应走 503 降级，禁止回退 mock。"""

    def __init__(self) -> None:
        super().__init__(
            "engine_timeout",
            "人脸引擎分析超时",
            503,
            retry_after=1,
        )


class SeetaUnavailableError(RuntimeError):
    """SeetaFace6 不可用：启动即失败，明确报错，绝不静默回退 mock。"""
