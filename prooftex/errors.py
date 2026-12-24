class ProofTeXError(Exception):
    """可预期的业务错误，CLI 以 JSON 输出 code 与 message。"""

    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details
