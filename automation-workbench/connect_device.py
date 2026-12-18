"""Run APP LAB device operations on the computer that has the USB connection."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
from ctypes import wintypes
from getpass import getpass
import json
import os
from pathlib import Path
import re
import socket
from tempfile import TemporaryDirectory
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

import device
import project_files
from apk_install import ApkTransfers
from appium_service import AppiumService
from engine import Engine, RunStopped, environment, pytest_dependency_error, test_project_error
from run_reports import FAILURE_SCREENSHOT


PACKAGE = r"[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+"
COMPONENT = rf"{PACKAGE}/\.?[A-Za-z_$][A-Za-z0-9_.$]*"
SERIAL = r"[A-Za-z0-9][A-Za-z0-9_.:\-]{0,149}"
DUMP = r"/data/local/tmp/app-lab-[0-9a-f]{32}\.xml"
ADB_ACTIONS = (
    r"exec-out screencap -p", rf"exec-out cat {DUMP}",
    rf"shell uiautomator dump (?:--compressed )?{DUMP}", rf"shell rm -f {DUMP}",
    rf"shell am start -W -n {COMPONENT}", rf"shell am force-stop {PACKAGE}",
    rf"shell dumpsys package {PACKAGE}", r"shell dumpsys activity activities",
    r"shell input tap -?[0-9]{1,7} -?[0-9]{1,7}",
    r"shell input swipe(?: -?[0-9]{1,7}){5}", r"shell input keyevent (?:3|4|KEYCODE_DEL|KEYCODE_WAKEUP)",
    r"shell input keyevent KEYCODE_MOVE_END(?: KEYCODE_DEL){1,82}",
    r"shell input keycombination KEYCODE_CTRL_LEFT KEYCODE_A", r"shell input text [a-zA-Z0-9.%_@+\-]{1,240}",
)
ARTIFACT_LIMIT = 20 * 1024 * 1024
PAIRING_CODE = re.compile(r"[A-Za-z0-9_-]{32}")


def local_profile(profile):
    package = profile.get("appPackage", "")
    activity = profile.get("appActivity", "")
    port = str(profile.get("port", "4723"))
    if (package and not re.fullmatch(PACKAGE, package)) or (activity and not re.fullmatch(r"\.?[A-Za-z_$][A-Za-z0-9_.$]*", activity)):
        raise ValueError("App 执行配置无效。")
    if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
        raise ValueError("Appium 端口无效。")
    return {"ip": "127.0.0.1", "port": port, "appPackage": package, "appActivity": activity}


def validate_serial(serial):
    if not isinstance(serial, str) or not re.fullmatch(SERIAL, serial):
        raise ValueError("Android 设备序列号无效。")


class LocalRun:
    def __init__(self, stopped):
        self.stopped = stopped

    def get_run(self, run_id):
        return {"stopRequested": self.stopped.is_set()}

    def update_run(self, run_id, **fields):
        return True


def configure_test_project():
    config = device.ROOT / "test-project-path.txt"
    try:
        path = config.read_text(encoding="utf-8-sig").strip().strip('"')
    except FileNotFoundError:
        return
    except (OSError, UnicodeError) as error:
        raise ValueError(f"无法读取 {config.name}，请将共享项目路径保存为 UTF-8 文本。") from error
    if not path:
        return
    project = Path(path)
    if not project.is_absolute() or "\n" in path or "\r" in path:
        raise ValueError(f"请在 {config.name} 中填写一行 KM_PytestAuto 的完整路径。")
    device.PROJECT = project_files.PROJECT = project
    device.CONFIG = project / "config" / "activity.yaml"
    os.environ["WORKBENCH_TEST_PROJECT"] = str(project)


def run_case(task, stopped):
    case = task["case"]
    index = task["index"]
    if type(index) is not int or not 1 <= index <= 50:
        raise ValueError("用例序号无效。")
    reruns = task.get("reruns")
    if reruns is not None and (type(reruns) is not int or not 0 <= reruns <= 10):
        raise ValueError("失败重跑次数须为 0 到 10 的整数。")
    kind = case["engine"]
    if kind in ("pytest", "yaml") and (error := test_project_error() or pytest_dependency_error()):
        raise ValueError(error)
    serial = task["serial"]
    if kind != "health":
        validate_serial(serial)
    if kind == "pytest":
        target = case.get("target", "testcase/test_All.py::TestAll::test_case_001")
        local = next((entry for entry in project_files.pytest_cases() if entry["target"] == target), None)
        if not local:
            raise ValueError("本机没有这条 Pytest 用例，请同步测试项目。")
        if case.get("revision") != project_files.case_revision(case):
            raise ValueError("本机 Pytest 项目版本与共享用例不同，请同步测试项目。")
    elif kind == "adb":
        case = {**case, "steps": [device.validate_step(step) for step in case["steps"]]}
    elif kind not in ("health", "yaml"):
        raise ValueError("用例类型无效。")
    profile = local_profile(task["profile"])
    with TemporaryDirectory(prefix="app-lab-case-") as directory:
        folder = Path(directory)
        source = None
        if kind == "yaml":
            raw = task["source"]
            if not isinstance(raw, str) or len(raw.encode("utf-8")) > project_files.ARCHIVE_YAML_BYTES:
                raise ValueError("YAML 文件无效或过大。")
            document = project_files.read_yaml(raw)
            project_files.validate_yaml_steps(document.get("testcase"), limit=project_files.ARCHIVE_YAML_STEPS)
            source = folder / "case.yaml"
            source.write_text(raw, encoding="utf-8")
        engine = Engine(LocalRun(stopped), folder)
        pictures, details = [], {"steps": []}
        error = ""
        with (folder / "execution.log").open("ab", buffering=0) as log:
            try:
                status = engine.execute_case(case, serial, folder, index, log, pictures, details, "local", profile, source,
                                             reruns=reruns)
            except (RunStopped, RuntimeError, device.DeviceError, OSError, ValueError) as problem:
                status = "stopped" if isinstance(problem, RunStopped) else "failed"
                error = str(problem)
                log.write((error + "\n").encode("utf-8", "replace"))
                if kind == "adb":
                    engine.capture_evidence(serial, folder, index, pictures, details, log)
        failures = {}
        for failure in details.get("failureEvidence", []):
            name = failure.get("screenshot")
            if name and re.fullmatch(FAILURE_SCREENSHOT, name):
                failures[name] = failure
        files = [folder / f"pytest-{index}.xml", folder / f"steps-{index}.jsonl",
                 *(folder / name for name in failures), *(folder / name for name in pictures)]
        artifacts = {}
        with (folder / "execution.log").open("rb") as log:
            log.seek(max(0, (folder / "execution.log").stat().st_size - 1024 * 1024))
            data = log.read(1024 * 1024)
        artifacts["execution.log"] = base64.b64encode(data).decode("ascii")
        remaining = ARTIFACT_LIMIT - len(data)
        for file in files:
            if file.is_file():
                if file.stat().st_size > remaining:
                    details["evidenceWarning"] = "本机证据超过上传大小限制。"
                    continue
                content = file.read_bytes()
                remaining -= len(content)
                artifacts[file.name] = base64.b64encode(content).decode("ascii")
        for name in failures.keys() - artifacts.keys():
            failures[name].pop("screenshot", None)
        return {"status": status, "error": error, "details": details, "artifacts": artifacts}


class Connector:
    def __init__(self, appium):
        self.appium = appium
        self.apk_transfers = ApkTransfers()
        self.appium_lock = threading.Lock()

    def execute(self, operation, arguments, stopped):
        if operation == "environment":
            return {**environment(), "appium": self.appium_status(arguments["profile"], "status"),
                    "testProjectError": test_project_error() or pytest_dependency_error()}
        if operation == "appium":
            if (arguments["action"] == "status" and arguments.get("checkProject")
                    and (error := test_project_error() or pytest_dependency_error())):
                raise ValueError(error)
            return self.appium_status(arguments["profile"], arguments["action"])
        if operation == "case":
            return run_case(arguments, stopped)
        serial = arguments.get("serial")
        if operation == "inspection-apk":
            return self.apk_transfers.execute(arguments, stopped)
        if operation == "inspection-input":
            validate_serial(serial)
            if stopped.is_set():
                raise ValueError("App 功能检查已取消。")
            return device.inspection_input(serial, arguments["package"], arguments["bounds"], arguments["value"],
                                           password=arguments["password"])
        if operation == "adb":
            parts = arguments["parts"]
            if parts == ["devices", "-l"] and serial is None:
                return base64.b64encode(device.adb(*parts)).decode("ascii")
            validate_serial(serial)
            if not isinstance(parts, list) or not all(isinstance(part, str) and part and not any(c.isspace() for c in part) for part in parts):
                raise ValueError("Android 操作参数无效。")
            if not any(re.fullmatch(pattern, " ".join(parts)) for pattern in ADB_ACTIONS):
                raise ValueError("连接器不支持该 Android 操作。")
            seconds = min(16, max(1, arguments["seconds"]))
            return base64.b64encode(device.adb(*parts, serial=serial, timeout=seconds)).decode("ascii")
        validate_serial(serial)
        if operation == "credential":
            value = project_files.resolve_huange_credential(arguments["reference"], arguments["element"], arguments["package"])
            try:
                device.perform(serial, device.validate_step({"action": "text", "value": value}))
            except (ValueError, device.DeviceError) as error:
                raise ValueError("本机测试账号无法输入。") from error
            return None
        if operation == "hierarchy":
            return device.uiautomator2_xml(serial, timeout=min(16, max(1, arguments["seconds"])))
        if operation == "capture":
            device.select_device(serial)
            return device.capture_page(serial)
        raise ValueError("未知的连接器操作。")

    def appium_status(self, profile, action):
        profile = local_profile(profile)
        with self.appium_lock:
            if action == "status":
                result = self.appium.status(profile)
            elif action == "start":
                result = self.appium.start(profile)
            elif action == "stop":
                result = self.appium.stop(profile)
            else:
                raise ValueError("Appium 操作无效。")
        return {**result, "logPath": ""}

    def result(self, task, stopped):
        try:
            return {"value": self.execute(task["operation"], task["arguments"], stopped)}
        except Exception as error:
            return {"error": str(error)[:1000] or type(error).__name__}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_usb():
    if not device.adb_path():
        return "未找到 ADB。请安装 Android SDK Platform-Tools，重开连接器。"
    try:
        phones = device.devices()
    except device.DeviceError:
        return "ADB 启动失败。请在本机运行 adb devices 检查。"
    online = sum(phone["status"] == "device" for phone in phones)
    pending = sum(phone["status"] == "unauthorized" for phone in phones)
    if pending:
        return f"已识别 {online} 台可用设备，{pending} 台待授权。请解锁手机并允许 USB 调试。"
    if online:
        return f"已识别 {online} 台可用 Android 设备。"
    if phones:
        return "ADB 已识别设备，当前设备离线。请重新插拔数据线并解锁手机。"
    return "ADB 已就绪，暂无设备。请用 USB 数据线连接手机并开启 USB 调试。"


def configure_android_tools():
    adb = device.adb_path()
    if not adb:
        return
    tools = Path(adb).resolve().parent
    os.environ["PATH"] = str(tools) + os.pathsep + os.environ.get("PATH", "")
    if tools.name.lower() == "platform-tools":
        os.environ.setdefault("ANDROID_HOME", os.environ.get("ANDROID_SDK_ROOT") or str(tools.parent))


def read_windows_clipboard():
    user32 = ctypes.WinDLL("user32")
    kernel32 = ctypes.WinDLL("kernel32")
    user32.OpenClipboard.argtypes = (wintypes.HWND,)
    user32.GetClipboardData.argtypes = (wintypes.UINT,)
    user32.GetClipboardData.restype = wintypes.HANDLE
    kernel32.GlobalLock.argtypes = (wintypes.HGLOBAL,)
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalSize.argtypes = (wintypes.HGLOBAL,)
    kernel32.GlobalSize.restype = ctypes.c_size_t
    kernel32.GlobalUnlock.argtypes = (wintypes.HGLOBAL,)
    if not user32.OpenClipboard(None):
        return ""
    try:
        handle = user32.GetClipboardData(13)  # CF_UNICODETEXT
        size = kernel32.GlobalSize(handle) if handle else 0
        if not 0 < size <= 4096:
            return ""
        pointer = kernel32.GlobalLock(handle)
        if not pointer:
            return ""
        try:
            return ctypes.wstring_at(pointer, size // ctypes.sizeof(ctypes.c_wchar)).split("\0", 1)[0]
        finally:
            kernel32.GlobalUnlock(handle)
    finally:
        user32.CloseClipboard()


def read_pairing_code():
    prompt = "网页显示的配对码"
    if os.name == "nt":
        prompt += "（复制后直接按回车读取剪贴板，也可手动输入）"
    while True:
        raw = getpass(prompt + "：").strip()
        from_clipboard = not raw and os.name == "nt"
        if from_clipboard:
            raw = read_windows_clipboard().strip()
        if len(raw) >= 2 and raw[0] in ("'", '"') and raw[-1] == raw[0]:
            raw = raw[1:-1].strip()
        if PAIRING_CODE.fullmatch(raw):
            return raw
        source = "剪贴板里" if from_clipboard else "输入内容里"
        print(f"{source}没有有效的配对码。请在网页点击「复制配对码」后重试，或按 Ctrl+C 退出。", flush=True)


def connection_origin(value):
    if not isinstance(value, str):
        return ""
    origin = value.strip().rstrip("/")
    if any(character.isspace() for character in origin):
        return ""
    try:
        parsed = urlsplit(origin)
        port = parsed.port
    except ValueError:
        return ""
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None
            or parsed.path or parsed.query or parsed.fragment or port == 0):
        return ""
    return origin


def clipboard_connection():
    try:
        details = json.loads(read_windows_clipboard())
    except ValueError:
        return None
    if isinstance(details, dict):
        origin = connection_origin(details.get("appLabUrl"))
        code = details.get("pairingCode")
        if origin and isinstance(code, str) and PAIRING_CODE.fullmatch(code):
            return origin, code
    return None


def read_connection(command_url, parser):
    if command_url is not None:
        origin = connection_origin(command_url)
        if not origin:
            parser.error("请输入页面显示的 APP LAB 地址。")
        return origin, read_pairing_code()
    prompt = "共享 APP LAB 地址"
    if os.name == "nt":
        prompt += "（网页已点「复制连接信息」时直接按回车）"
    while True:
        raw = input(prompt + "：")
        if not raw.strip() and os.name == "nt":
            details = clipboard_connection()
            if details:
                return details
            print("请先在网页点击「复制连接信息」，再回到窗口按回车。", flush=True)
        else:
            origin = connection_origin(raw)
            if origin:
                return origin, read_pairing_code()
            print("请输入页面显示的 APP LAB 地址，或按 Ctrl+C 退出。", flush=True)


def run_connector(origin, code, computer, connector):
    opener = build_opener(ProxyHandler({}), NoRedirect())
    instance = uuid4().hex
    label = socket.gethostname()[:80]
    work = {}
    last_connected = time.monotonic()
    connected = False
    disconnected = False
    with ThreadPoolExecutor(max_workers=4) as worker:
        try:
            while True:
                results = {key: future.result() for key, (future, _) in work.items() if future.done()}
                active = [key for key in work if key not in results]
                request = Request(origin + "/api/device-agent/poll", method="POST", headers={
                    "Content-Type": "application/json", "Authorization": "Bearer " + code,
                }, data=json.dumps({"instance": instance, "computer": computer, "name": label,
                                    "active": active, "results": results, "appInspection": 2},
                                   ensure_ascii=False).encode("utf-8"))
                try:
                    with opener.open(request, timeout=8) as response:
                        state = json.load(response)
                except OSError as error:
                    if isinstance(error, HTTPError) and error.code < 500:
                        if error.code in (401, 409):
                            message = "配对码无效或已使用，请在当前网页重新生成。"
                        elif error.code == 403:
                            message = "共享后台拒绝连接，请核对网页地址和局域网访问设置。"
                        else:
                            message = "请确认填写的是共享后台地址，并从网页重新下载连接器。"
                        error.close()
                        raise RuntimeError(f"{message}（HTTP {error.code}）") from error
                    if isinstance(error, HTTPError):
                        error.close()
                    if time.monotonic() - last_connected >= 16:
                        raise RuntimeError(f"连接不到共享后台 {origin}，请核对地址并检查局域网连接。") from error
                    if not disconnected:
                        print("连接暂时中断，正在重试。", flush=True)
                        disconnected = True
                    time.sleep(1)
                    continue
                if not connected or disconnected:
                    print("已连接到 APP LAB。请保持此窗口开启。", flush=True)
                    connected, disconnected = True, False
                last_connected = time.monotonic()
                for key in results:
                    work.pop(key)
                for key in state["cancel"]:
                    if key in work:
                        work[key][1].set()
                for task in state["tasks"]:
                    stop = threading.Event()
                    if task["arguments"].get("cancelRequested"):
                        stop.set()
                    work[task["id"]] = (worker.submit(connector.result, task, stop), stop)
                if active:
                    time.sleep(.35)
        finally:
            for _, stop in work.values():
                stop.set()


def main():
    parser = argparse.ArgumentParser(description="APP LAB 本机设备连接器")
    parser.add_argument("url", nargs="?", help="共享 APP LAB 地址")
    args = parser.parse_args()
    version = (device.ROOT / "connector-version.txt").read_text(encoding="ascii").strip()
    print(f"APP LAB 设备连接器 {version}", flush=True)
    try:
        configure_test_project()
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    configure_android_tools()
    print(check_usb(), flush=True)
    try:
        origin, code = read_connection(args.url, parser)
    except (EOFError, KeyboardInterrupt):
        return
    print(f"正在连接 {origin}", flush=True)
    runtime = device.ROOT / ".runtime"
    runtime.mkdir(exist_ok=True)
    identity = runtime / "device-connector-id"
    try:
        with identity.open("x", encoding="ascii") as file:
            file.write(uuid4().hex)
    except FileExistsError:
        pass
    computer = identity.read_text(encoding="ascii").strip()
    working_directory = device.ROOT
    if not os.environ.get("WORKBENCH_TEST_PROJECT") and device.PROJECT.is_dir():
        working_directory = device.PROJECT
    appium = AppiumService(runtime / "device-appium.log", working_directory=working_directory)
    connector = Connector(appium)
    try:
        run_connector(origin, code, computer, connector)
    except KeyboardInterrupt:
        pass
    except RuntimeError as error:
        parser.exit(1, f"{error}\n")
    finally:
        try:
            connector.apk_transfers.close()
        finally:
            appium.close()


if __name__ == "__main__":
    main()
