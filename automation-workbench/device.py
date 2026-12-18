"""Android device discovery, execution and screenshots."""

import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
from urllib.request import ProxyHandler, build_opener
from uuid import uuid4


ROOT = Path(__file__).resolve().parent
PROJECT = Path(os.environ.get("WORKBENCH_TEST_PROJECT") or (
    ROOT.parent if (ROOT.parent / "common" / "GetDriver.py").is_file() else ROOT.parent / "KM_PytestAuto"
))
CONFIG = PROJECT / "config" / "activity.yaml"
station_context = ContextVar("device_station", default=None)
MAX_PAGE_XML_BYTES = 4_000_000

HIERARCHY_WORKER = r"""
import contextlib
import struct
import sys

sys.path.insert(0, sys.argv[2])
output = sys.stdout.buffer
with contextlib.redirect_stdout(sys.stderr):
    import uiautomator2 as u2
    phone = None
    for _ in sys.stdin.buffer:
        page = b''
        for attempt in range(2):
            try:
                if phone is None:
                    phone = u2.connect_usb(sys.argv[1])
                page = phone.dump_hierarchy().encode('utf-8')
                break
            except Exception:
                phone = None
        output.write(struct.pack('>I', len(page)))
        output.write(page)
        output.flush()
"""


class DeviceError(Exception):
    pass


@contextmanager
def use_station(station):
    current = station_context.set(station)
    try:
        yield
    finally:
        station_context.reset(current)


def adb_path():
    program = shutil.which("adb")
    if program:
        return program
    roots = [os.environ.get("ANDROID_HOME"), os.environ.get("ANDROID_SDK_ROOT")]
    if os.name == "nt" and (local_app_data := os.environ.get("LOCALAPPDATA")):
        roots.append(Path(local_app_data) / "Android" / "Sdk")
    name = "adb.exe" if os.name == "nt" else "adb"
    for root in roots:
        if root:
            candidate = Path(root) / "platform-tools" / name
            if candidate.is_file():
                return str(candidate.resolve())
    return None


def adb(*parts, serial=None, timeout=8):
    station = station_context.get()
    if station:
        encoded = station.call("adb", parts=list(parts), serial=serial, seconds=timeout, timeout=timeout + 6)
        return base64.b64decode(encoded, validate=True)
    program = adb_path()
    if not program:
        raise DeviceError("找不到 ADB，请安装 Android SDK Platform-Tools 并加入 PATH。")
    target = ["-s", serial] if serial else []
    try:
        result = subprocess.run(
            [program, *target, *parts], capture_output=True, check=True,
            timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return result.stdout
    except subprocess.TimeoutExpired as error:
        raise DeviceError("ADB 操作超时，请检查设备连接。") from error
    except subprocess.CalledProcessError as error:
        raise DeviceError(error.stderr.decode("utf-8", "replace").strip() or "ADB 操作失败。") from error


def devices():
    output = adb("devices", "-l").decode("utf-8", "replace")
    found = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 2 or fields[1] not in {"device", "offline", "unauthorized", "recovery"}:
            continue
        serial, status, *details = fields
        model = next((item[6:].replace("_", " ") for item in details if item.startswith("model:")), serial)
        found.append({"serial": serial, "status": status, "model": model})
    return found


def select_device(serial):
    if not isinstance(serial, str) or not re.fullmatch(r"[a-zA-Z0-9_.:\-]+", serial):
        raise DeviceError("请先选择一台在线的 Android 设备。")
    if not any(item["serial"] == serial and item["status"] == "device" for item in devices()):
        raise DeviceError("设备已离线或尚未授权，请检查 USB 调试连接。")
    return serial


def settings():
    defaults = {"ip": "127.0.0.1", "port": "4723"}
    if CONFIG.is_file():
        for line in CONFIG.read_text(encoding="utf-8-sig").splitlines():
            match = re.fullmatch(r"(ip|port|appPackage|appActivity):\s*([\w.:-]+)\s*(?:#.*)?", line)
            if match:
                defaults[match[1]] = match[2]
    return defaults


def appium_status(config=None):
    config = config if config is not None else settings()
    host = config["ip"]
    hostname = f"[{host}]" if ":" in host else host
    base = f"http://{hostname}:{config['port']}/wd/hub"
    try:
        with build_opener(ProxyHandler({})).open(base + "/status", timeout=1.5) as response:
            status = json.loads(response.read(65536)).get("value", {})
            version = status.get("build", {}).get("version", "")
            ready = status.get("ready", bool(version))
            return {"ready": ready is True, "url": base}
    except (OSError, ValueError, AttributeError):
        return {"ready": False, "url": base}


def screenshot(serial):
    picture = adb("exec-out", "screencap", "-p", serial=serial, timeout=12)
    if len(picture) < 24 or not picture.startswith(b"\x89PNG\r\n\x1a\n"):
        raise DeviceError("无法获取设备截图。")
    return picture


def page_xml(raw):
    if len(raw) > MAX_PAGE_XML_BYTES or b"<!DOCTYPE" in raw.upper():
        raise ValueError("页面 XML 过大或格式不受支持。")
    xml = raw.decode("utf-8")
    root = ET.fromstring(xml)
    if root.tag != "hierarchy":
        raise ValueError("无法识别手机页面 XML。")
    for node in root.iter("node"):
        if node_bounds(node):
            return xml
    return ""


def node_bounds(node):
    bounds = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", node.get("bounds", ""))
    if bounds:
        left, top, right, bottom = map(int, bounds.groups())
        if right > left and bottom > top:
            return left, top, right, bottom
    return None


def uiautomator2_xml(serial, *, timeout=12):
    station = station_context.get()
    if station:
        return station.call("hierarchy", serial=serial, seconds=timeout, timeout=timeout + 6)
    # Use the ADB-selected USB transport and bound the call, including agent startup.
    script = ("import sys; sys.path.insert(0, sys.argv[2]); import uiautomator2 as u2; "
              "sys.stdout.buffer.write(u2.connect_usb(sys.argv[1]).dump_hierarchy().encode('utf-8'))")
    try:
        driver_path = ROOT / ".runtime" / "phone-driver"
        result = subprocess.run([sys.executable, "-B", "-c", script, serial, str(driver_path)], capture_output=True,
                                timeout=timeout, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return page_xml(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError, ET.ParseError):
        return ""


def read_hierarchy_response(stream, result):
    try:
        header = stream.read(4)
        if len(header) == 4:
            size = struct.unpack(">I", header)[0]
            if 0 < size <= MAX_PAGE_XML_BYTES:
                raw = stream.read(size)
                if len(raw) == size:
                    result.put(page_xml(raw))
                    return
    except (OSError, ValueError, ET.ParseError):
        pass
    result.put("")


@contextmanager
def hierarchy_reader(serial):
    if station_context.get():
        yield uiautomator2_xml
        return

    worker = None
    failures = 0

    def stop():
        nonlocal worker
        if worker is None:
            return
        if worker.poll() is None:
            worker.kill()
        worker.wait()
        with suppress(OSError):
            worker.stdin.close()
        worker.stdout.close()
        worker = None

    def read(selected, *, timeout=12):
        nonlocal worker, failures
        if selected != serial:
            raise ValueError("页面读取器绑定的手机不一致。")
        if failures >= 2:
            return uiautomator2_xml(serial, timeout=timeout)
        try:
            if worker is None:
                driver = str(ROOT / ".runtime" / "phone-driver")
                worker = subprocess.Popen([sys.executable, "-B", "-c", HIERARCHY_WORKER, serial, driver],
                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            worker.stdin.write(b"\n")
            worker.stdin.flush()
            result = Queue()
            Thread(target=read_hierarchy_response, args=(worker.stdout, result), daemon=True).start()
            if page := result.get(timeout=timeout):
                failures = 0
                return page
        except (OSError, Empty):
            pass
        stop()
        failures += 1
        return ""

    try:
        yield read
    finally:
        stop()


def inspection_input(serial, package, bounds, value, *, password=False):
    if (not isinstance(package, str) or not re.fullmatch(r"[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+", package)
            or not isinstance(bounds, (list, tuple)) or len(bounds) != 4
            or any(type(point) is not int or not 0 <= point <= 16384 for point in bounds)
            or bounds[0] >= bounds[2] or bounds[1] >= bounds[3]
            or not isinstance(value, str) or not 1 <= len(value) <= 128
            or any(ord(char) < 32 or ord(char) == 127 for char in value)
            or type(password) is not bool):
        raise DeviceError("登录字段或测试账号格式无效。")
    if station := station_context.get():
        station.call("inspection-input", serial=serial, package=package, bounds=bounds, value=value,
                     password=password, timeout=22)
        return
    script = """
import json
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, sys.argv[2])
import uiautomator2 as u2

package, bounds, value, password = json.load(sys.stdin)
left, top, right, bottom = bounds
match = f"[{left},{top}][{right},{bottom}]"
phone = u2.connect_usb(sys.argv[1])

def inputs():
    return [node for node in ET.fromstring(phone.dump_hierarchy()).iter("node")
            if node.get("package") == package and node.get("enabled") != "false"
            and node.get("displayed") != "false" and node.get("class", "").endswith("EditText")
            and (node.get("password") == "true") == password]

node = next((node for node in inputs() if node.get("bounds") == match), None)
if node is None:
    raise SystemExit(1)
selector = {"packageName": package, "className": node.get("class"), "focused": True}
if resource := node.get("resource-id"):
    selector["resourceId"] = resource
phone.click((left + right) // 2, (top + bottom) // 2)
if len([item for item in inputs() if item.get("focused") == "true"
        and item.get("class") == selector["className"]
        and (not resource or item.get("resource-id") == resource)]) != 1:
    raise SystemExit(1)
if phone(**selector).set_text(value, timeout=2) is False:
    raise SystemExit(1)
"""
    try:
        subprocess.run(
            [sys.executable, "-B", "-c", script, serial, str(ROOT / ".runtime" / "phone-driver")],
            input=json.dumps([package, bounds, value, password]).encode(), stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, check=True, timeout=16,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        raise DeviceError("未能在当前 App 的登录字段填入测试账号信息。") from None


def read_page_xml(serial, mode, *, timeout=12):
    path = f"/data/local/tmp/app-lab-{uuid4().hex}.xml"
    try:
        result = adb("shell", "uiautomator", "dump", *mode, path, serial=serial, timeout=timeout)
        if b"ERROR:" in result.upper():
            raise DeviceError("Android 未能导出页面结构。")
        return page_xml(adb("exec-out", "cat", path, serial=serial, timeout=min(timeout, 8)))
    finally:
        try:
            adb("shell", "rm", "-f", path, serial=serial, timeout=3)
        except DeviceError:
            pass


def page_hierarchy(serial, *, timeout=12, modes=((), ("--compressed",))):
    xml = message = ""
    failures = 0
    for mode in modes:
        try:
            xml = read_page_xml(serial, mode, timeout=timeout)
        except (DeviceError, ValueError, ET.ParseError):
            failures += 1
        if xml:
            break
    else:
        message = "Android 未返回可选取的元素。请切换到目标页面后重新读取。"
        if failures == len(modes):
            message = "手机页面结构读取失败。请保持手机解锁，等页面稳定后重新读取。"
    return xml, message


def capture_page(serial):
    xml = uiautomator2_xml(serial, timeout=8)
    message = ""
    if not xml:
        xml, message = page_hierarchy(serial)
    image = base64.b64encode(screenshot(serial)).decode("ascii")
    return {"image": image, "xml": xml, "message": message}


def validate_step(step):
    if not isinstance(step, dict):
        raise ValueError("步骤格式错误。")
    action = step.get("action")
    if action in ("tap", "swipe"):
        keys = ("x", "y") if action == "tap" else ("x", "y", "endX", "endY")
        points = {}
        for key in keys:
            value = step.get(key)
            if type(value) not in (int, float) or not 0 <= value <= 1:
                raise ValueError("坐标必须在屏幕范围内。")
            points[key] = round(value, 5)
        return {"action": action, **points}
    if action == "wait":
        seconds = step.get("seconds")
        if type(seconds) is not int or not 1 <= seconds <= 30:
            raise ValueError("等待时间必须在 1 到 30 秒之间。")
        return {"action": action, "seconds": seconds}
    if action == "text":
        value = step.get("value")
        if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9 ._@+\-]{1,80}", value):
            raise ValueError("输入文本仅支持英文字母、数字、空格和 . _ @ + -，最多 80 个字符。")
        return {"action": action, "value": value}
    if action in ("back", "home", "launch", "screenshot", "expect_app"):
        return {"action": action}
    raise ValueError("不支持该设备操作。")


def perform(serial, step, config=None):
    action = step["action"]
    if action in ("tap", "swipe"):
        width, height = struct.unpack(">II", screenshot(serial)[16:24])
        args = [str(round(step["x"] * (width - 1))), str(round(step["y"] * (height - 1)))]
        if action == "swipe":
            args += [str(round(step["endX"] * (width - 1))), str(round(step["endY"] * (height - 1))), "380"]
        adb("shell", "input", action, *args, serial=serial)
    elif action in ("back", "home"):
        adb("shell", "input", "keyevent", {"back": "4", "home": "3"}[action], serial=serial)
    elif action == "text":
        adb("shell", "input", "text", step["value"].replace(" ", "%s"), serial=serial)
    elif action in ("launch", "expect_app"):
        config = config or settings()
        package = config.get("appPackage")
        activity = config.get("appActivity")
        if not package or not activity:
            raise DeviceError("现有项目未配置测试 App。")
        if action == "launch":
            output = adb("shell", "am", "start", "-W", "-n", f"{package}/{activity}", serial=serial)
            message = output.decode("utf-8", "replace")
            if "Error" in message or "Exception" in message or "Status: timeout" in message:
                raise DeviceError(message.strip())
        else:
            result = adb("shell", "dumpsys", "activity", "activities", serial=serial).decode("utf-8", "replace")
            top = re.findall(r"(?:topResumedActivity|mResumedActivity|ResumedActivity)[^\r\n]*?\bu\d+\s+([\w.]+)/", result)
            if package not in top:
                raise DeviceError(f"前台应用校验失败，预期为 {package}。")


def native_environment():
    return {**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"}


def installed_app(serial, package):
    raw = adb("shell", "dumpsys", "package", package, serial=serial).decode("utf-8", "replace")
    version_name = re.search(r"^\s*versionName=(.+)$", raw, re.MULTILINE)
    version_code = re.search(r"^\s*versionCode=(\d+)", raw, re.MULTILINE)
    if not version_name and not version_code:
        raise DeviceError(f"设备未安装 {package}，或无法读取安装信息。")
    return {"package": package, "versionName": version_name[1].strip() if version_name else "",
            "versionCode": version_code[1] if version_code else ""}
