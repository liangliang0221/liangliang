"""Local credential storage and isolated Codex CLI requests."""

import base64
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import tomllib
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class CodexError(ValueError):
    pass


class CodexTimeoutError(CodexError):
    pass


class CodexCapabilityError(CodexError):
    def __init__(self, capability, message):
        super().__init__(message)
        self.capability = capability


TOKEN_KINDS = {"access", "api"}
REASONING_EFFORTS = frozenset(("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"))
CHAT_ENDPOINT = "/chat/completions"
TOKEN_SETUP = "请在「设备与帮助 → 配置 Codex」填写 OpenAI API Key。"
QUOTA_ERROR = "OpenAI API 额度不足。请检查密钥所在项目的余额和用量限制。"
MODEL_ERROR = "当前凭据无法使用所选模型。请核对「配置 Codex」中的模型名称和访问权限。"
REASONING_ERROR = "当前模型不支持所选推理强度。"


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def protect(data, decrypt=False):
    if os.name != "nt":
        raise CodexError("此工作台的 Token 加密存储需要 Windows。")
    buffer = ctypes.create_string_buffer(data)
    source = DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    target = DataBlob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    operation.argtypes = [ctypes.POINTER(DataBlob), ctypes.c_void_p, ctypes.c_void_p,
                          ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DataBlob)]
    operation.restype = wintypes.BOOL
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise CodexError("Windows 无法读取或加密 Codex Token，请重新配置。")
    release = ctypes.WinDLL("kernel32").LocalFree
    release.argtypes = [ctypes.c_void_p]
    release.restype = ctypes.c_void_p
    try:
        return ctypes.string_at(target.data, target.size)
    finally:
        release(target.data)


def executable():
    candidates = (shutil.which("codex"), os.environ.get("CODEX_APP_RUNTIME_CLI_PATH"))
    return next((path for path in candidates if path and Path(path).is_file()), None)


def local_config():
    path = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "config.toml"
    try:
        with path.open("rb") as stream:
            return tomllib.load(stream)
    except (OSError, ValueError):
        return {}


def default_model():
    model = os.environ.get("WORKBENCH_CODEX_MODEL", "").strip() or local_config().get("model", "")
    return model if isinstance(model, str) else ""


def cli_environment():
    return {key: value for key, value in os.environ.items()
            if key.upper() not in {"OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_HOME"}}


def generation_error(output, fallback="Codex 模型请求失败，请检查模型权限和网络后重试。"):
    # CLI diagnostics may contain request details, so return fixed messages only.
    details = ((output.stderr or b"") + (output.stdout or b"")).lower()
    if any(term in details for term in (b"401 unauthorized", b"invalid_api_key", b"token_expired")):
        return "Codex 凭据未通过验证（401）。请检查凭据类型、有效期和填写内容。"
    if any(term in details for term in (b"insufficient_quota", b"billing_hard_limit_reached")):
        return QUOTA_ERROR
    if any(term in details for term in (b"model_not_found", b"does not have access to model", b"model is not supported")):
        return MODEL_ERROR
    if b"403 forbidden" in details:
        return "模型服务拒绝访问（403）。请检查密钥所在项目的权限及服务可用地区。"
    if b"429 too many requests" in details or b"rate_limit_exceeded" in details:
        return "模型服务限制了请求频率（429）。请稍后再试。"
    if any(term in details for term in (b"connection refused", b"dns error", b"certificate", b"error sending request", b"stream disconnected")):
        return "Codex 连接模型服务失败。请检查本机网络、代理和证书设置后重试。"
    return fallback


def validate_api_base(address):
    if not address:
        return ""
    invalid = "请输入有效的 API 地址，例如 https://api.example.com/v1。"
    if re.search(r"\s|[\\?#\x00-\x1f]", address):
        raise CodexError(invalid)
    try:
        parsed = urlsplit(address)
        port = parsed.port
    except ValueError as error:
        raise CodexError(invalid) from error
    if not parsed.hostname or parsed.username is not None or port == 0 or parsed.scheme not in ("http", "https"):
        raise CodexError(invalid)
    address = address.rstrip("/")
    if parsed.path.rstrip("/").endswith(("/responses", "/models")):
        raise CodexError("请填写接口基础地址，例如 https://api.example.com/v1。")
    return address.removesuffix(CHAT_ENDPOINT).rstrip("/")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def unsupported_effort(message, effort, *, param=None, code=None):
    if effort is None:
        return False
    message = message.casefold()
    rejected = any(word in message for word in ("unsupported", "invalid", "not supported", "unknown", "unrecognized",
                                               "not allowed", "unexpected", "supported values"))
    if not rejected and code not in ("unsupported_value", "invalid_value", "invalid_parameter", "unsupported_parameter"):
        return False
    if param == "reasoning_effort" or re.search(r"\b(?:model_)?reasoning[_ -]effort\b", message):
        return True
    # Some compatible providers drop the upstream parameter and error code.
    value = re.escape(effort)
    allowed = re.search(r"supported values (?:are|include):?([^\n]+)", message)
    return bool(allowed and re.search(rf"invalid value:?\s*['`\"]{value}['`\"]", message)
                and sum(bool(re.search(rf"\b{re.escape(item)}\b", allowed[1]))
                        for item in REASONING_EFFORTS) >= 2)


def request_api(profile, prompt, images, schema, timeout, *, reasoning_effort=None):
    base_url = validate_api_base(profile["baseUrl"])
    structured = {"name": "workbench_result", "strict": True, "schema": schema}
    parts = [{"type": "text", "text": prompt}]
    parts.extend({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{image}"}}
                 for mime, image in images)
    payload = {
        "model": profile["model"],
        "messages": [{"role": "user", "content": parts if images else prompt}],
        "response_format": {"type": "json_schema", "json_schema": structured},
    }
    # This gateway can time out on full requirements with the model's default reasoning effort.
    if reasoning_effort is not None:
        payload["reasoning_effort"] = reasoning_effort
    elif timeout is None and base_url == "https://api.ai-pixel.online/v1" and profile["model"] == "gpt-6.2-sol":
        payload["reasoning_effort"] = "low"
    request = Request(base_url + CHAT_ENDPOINT,
                      data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                      headers={"Content-Type": "application/json", "Authorization": "Bearer " + profile["token"]})
    try:
        with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            data = json.loads(response.read(2_000_000))
        content = data["choices"][0]["message"]["content"]
        result = json.loads(content)
    except HTTPError as error:
        try:
            details = json.loads(error.read(65536)).get("error", {})
        except (ValueError, AttributeError, OSError):
            details = {}
        finally:
            error.close()
        if not isinstance(details, dict):
            details = {}
        code = details.get("code")
        if error.code in (400, 403, 404, 422) and code == "model_not_found":
            raise CodexCapabilityError("model", MODEL_ERROR) from error
        if error.code in (400, 422) and unsupported_effort(str(details.get("message", "")), reasoning_effort,
                                                         param=details.get("param"), code=code):
            raise CodexCapabilityError("reasoning_effort", REASONING_ERROR) from error
        if error.code in range(300, 400):
            raise CodexError("API 地址发生跳转，请填写服务商提供的最终基础地址。") from error
        if error.code in (408, 504):
            raise CodexTimeoutError(f"模型服务响应超时（{error.code}）。") from error
        messages = {
            400: "API 服务拒绝了请求（400）。请核对模型名称，确认服务支持 JSON Schema 输出。",
            401: "API Key 未通过验证（401）。请确认地址和密钥来自同一服务商。",
            403: "API 服务拒绝访问（403）。请检查密钥和模型权限。",
            404: "API 服务未找到请求的模型或接口（404）。请核对模型名称和基础地址。",
            429: "API 请求受限（429）。请检查用量、额度或请求频率。",
        }
        message = messages.get(error.code, f"API 服务请求失败（{error.code}）。")
        if code in ("insufficient_quota", "billing_hard_limit_reached"):
            message = QUOTA_ERROR
        raise CodexError(message) from error
    except TimeoutError as error:
        raise CodexTimeoutError("等待模型服务响应超时。") from error
    except URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise CodexTimeoutError("连接模型服务超时。") from error
        raise CodexError("无法连接模型服务，请检查 API 地址和网络。") from error
    except OSError as error:
        raise CodexError("模型服务连接中断，请检查 API 地址和网络。") from error
    except (ValueError, TypeError, KeyError, IndexError, AttributeError) as error:
        raise CodexError("API 服务未返回完整的结构化数据，请确认所选模型支持 JSON Schema 输出。") from error
    return result


class CodexToken:
    def __init__(self, runtime):
        self.file = runtime / "codex-token.dpapi"

    def read(self):
        try:
            profile = json.loads(protect(self.file.read_bytes(), decrypt=True))
            if not isinstance(profile, dict):
                raise ValueError("Invalid Codex profile")
            return profile
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as error:
            raise CodexError("已保存的 Codex 配置无法读取。请用保存配置时的 Windows 账户启动工作台，或用当前账户重新保存一次。") from error

    def status(self):
        try:
            profile = self.read()
            kind = profile.get("kind")
            saved_token = kind in TOKEN_KINDS and bool(profile.get("token"))
            base_url = profile.get("baseUrl", "") if kind == "api" else ""
            available = bool(base_url or executable())
            if not available:
                message = "未找到 Codex CLI，请安装后再试。"
            else:
                message = "已保存 Token，可测试模型连接。" if saved_token else TOKEN_SETUP
            return {"configured": saved_token, "ready": saved_token and available, "message": message,
                    "savedToken": saved_token, "kind": kind if kind in TOKEN_KINDS else "access",
                    "model": profile.get("model") or ("" if kind == "api" else default_model()), "baseUrl": base_url}
        except CodexError as error:
            return {"configured": False, "ready": False, "message": str(error),
                    "savedToken": False, "readError": True, "kind": "access", "model": default_model(), "baseUrl": ""}

    def profile(self, token, kind, model, base_url=None):
        if kind not in TOKEN_KINDS:
            raise CodexError("请选择 Codex 连接方式。")
        if model and not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", model):
            raise CodexError("模型名称只能包含字母、数字、点、下划线和短横线。")
        current = {}
        if not token or (kind == "api" and base_url is None):
            saved = self.read()
            if saved.get("kind") == kind:
                current = saved
        previous_base = current.get("baseUrl", "")
        base_url = validate_api_base(previous_base if base_url is None else base_url) if kind == "api" else ""
        if not token:
            token = current.get("token", "")
            if not token:
                raise CodexError("请填写 Token。")
            target = urlsplit(base_url)
            if target.scheme == "http":
                previous = urlsplit(previous_base)
                if (previous.scheme, previous.hostname, previous.port or 80) != ("http", target.hostname, target.port or 80):
                    raise CodexError("请为新的 HTTP 服务填写对应的 API Key。")
        if not 8 <= len(token) <= 16384 or not token.isascii() or any(char.isspace() for char in token):
            raise CodexError("Token 格式不正确，请检查是否完整。")
        if base_url and not model:
            raise CodexError("请填写该 API 服务商提供的模型名称。")
        return {"token": token, "kind": kind, "model": model, "baseUrl": base_url}

    def save(self, profile):
        sealed = protect(json.dumps(profile).encode("utf-8"))
        with tempfile.NamedTemporaryFile(dir=self.file.parent, delete=False) as output:
            temporary = Path(output.name)
        try:
            temporary.write_bytes(sealed)
            temporary.replace(self.file)
        finally:
            temporary.unlink(missing_ok=True)
        return self.status()

    def clear(self):
        self.file.unlink(missing_ok=True)
        return self.status()

    def request(self, prompt, images, schema, profile=None, *, timeout=120, reasoning_effort=None):
        if reasoning_effort is not None and (
            not isinstance(reasoning_effort, str) or reasoning_effort not in REASONING_EFFORTS
        ):
            raise CodexError("推理强度配置无效。")
        if profile is None:
            profile = self.read()
        if profile.get("kind") not in TOKEN_KINDS or not profile.get("token"):
            raise CodexError(TOKEN_SETUP)
        if profile["kind"] == "api" and profile.get("baseUrl"):
            return request_api(profile, prompt, images, schema, timeout, reasoning_effort=reasoning_effort)
        program = executable()
        if not program:
            raise CodexError("未找到 Codex CLI，请安装后再试。")
        with tempfile.TemporaryDirectory(prefix="workbench-codex-") as directory:
            folder = Path(directory)
            isolated = folder / "codex"
            isolated.mkdir()
            environment = cli_environment()
            # Scope the CLI credential store to this request.
            environment["CODEX_HOME"] = str(isolated)
            options = {"capture_output": True, "env": environment, "cwd": folder,
                       "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
            method = "--with-api-key" if profile["kind"] == "api" else "--with-access-token"
            auth_options = ["-c", 'cli_auth_credentials_store="file"']
            try:
                login = subprocess.run([program, "login", *auth_options, method],
                                       input=(profile["token"] + "\n").encode("ascii"), timeout=15, **options)
                if login.returncode:
                    details = (login.stdout + login.stderr).lower()
                    if profile["kind"] == "access" and b"jwt" in details and b"format" in details:
                        raise CodexError("此令牌的格式不符合 Codex Access Token 要求。")
                    raise CodexError("Codex 未接受此 Token，请检查凭据类型和有效期。")
                cli_timeout = None if timeout is None else min(300 if reasoning_effort else 150, timeout + 30)
                return self.generate(program, folder, options, auth_options, profile, prompt, images, schema,
                                     timeout=cli_timeout, reasoning_effort=reasoning_effort)
            except subprocess.TimeoutExpired as error:
                message = generation_error(error, "Codex 请求超时，请检查网络或缩小用例范围。")
                raise CodexTimeoutError(message) from error
            except (OSError, json.JSONDecodeError) as error:
                raise CodexError("无法读取 Codex 返回的数据，请重试。") from error

    @staticmethod
    def generate(program, folder, options, auth_options, profile, prompt, images, schema, *, timeout,
                 reasoning_effort=None):
        schema_path, result = folder / "schema.json", folder / "result.json"
        schema_path.write_text(json.dumps(schema), encoding="utf-8")
        command = [program, "-a", "never", "exec", "--ephemeral", "--ignore-user-config",
                   "--disable", "shell_tool", "--disable", "plugins", "--disable", "hooks",
                   *auth_options, "-c", 'web_search="disabled"', "--sandbox", "read-only",
                   "--skip-git-repo-check", "--cd", str(folder), "--color", "never",
                   "--output-schema", str(schema_path), "-o", str(result)]
        if model := profile["model"] or ("" if profile["kind"] == "api" else default_model()):
            command.extend(("--model", model))
        if reasoning_effort is not None:
            command.extend(("-c", f'model_reasoning_effort="{reasoning_effort}"'))
        extensions = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
        for index, (mime, encoded) in enumerate(images, 1):
            path = folder / f"attachment-{index}{extensions[mime]}"
            path.write_bytes(base64.b64decode(encoded))
            command.extend(("--image", str(path)))
        output = subprocess.run([*command, "-"], input=prompt.encode("utf-8"), timeout=timeout, **options)
        if output.returncode or not result.is_file():
            error = generation_error(output)
            if error == MODEL_ERROR:
                raise CodexCapabilityError("model", error)
            details = (output.stderr or b"").decode("utf-8", "replace")
            if unsupported_effort(details, reasoning_effort):
                raise CodexCapabilityError("reasoning_effort", REASONING_ERROR)
            raise CodexError(error)
        return json.loads(result.read_text(encoding="utf-8-sig"))

    def test(self, profile):
        schema = {"type": "object", "properties": {"ok": {"type": "boolean"}},
                  "required": ["ok"], "additionalProperties": False}
        if self.request('只返回 JSON 对象 {"ok":true}。', [], schema, profile) != {"ok": True}:
            raise CodexError("Codex 的连接测试响应不完整，请重试。")
        return {"message": "Codex 模型连接成功。"}
