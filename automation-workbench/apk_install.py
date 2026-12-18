"""Inspect and install an APK on a selected Android device."""

import base64
import binascii
from dataclasses import dataclass
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile
import threading
import time
from zipfile import BadZipFile, ZipFile

import device


MAX_APK_SIZE = 300 * 1024 * 1024
APK_CHUNK_SIZE = 2 * 1024 * 1024
APK_INSTALL_TIMEOUT = 180
TRANSFER_EXPIRY = 600
TRANSFER_KEY = re.compile(r"[0-9a-f]{32}")
SERIAL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:\-]{0,149}")
PACKAGE = re.compile(r"[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+")
ACTIVITY = re.compile(r"\.?[A-Za-z_$][A-Za-z0-9_.$]*")


def check_serial(serial):
    if not isinstance(serial, str) or not SERIAL.fullmatch(serial):
        raise ValueError("请先选择一台 Android 设备。")


def badging_tools():
    executable_names = ("aapt", "aapt2")
    candidates = [Path(path).resolve() for name in executable_names if (path := shutil.which(name))]
    roots = [os.environ.get("ANDROID_HOME"), os.environ.get("ANDROID_SDK_ROOT")]
    if (adb := device.adb_path()) and Path(adb).resolve().parent.name.lower() == "platform-tools":
        roots.append(Path(adb).resolve().parents[1])
    if os.name == "nt" and (local_app_data := os.environ.get("LOCALAPPDATA")):
        roots.append(Path(local_app_data) / "Android" / "Sdk")
    suffix = ".exe" if os.name == "nt" else ""
    for root in dict.fromkeys(Path(item).resolve() for item in roots if item):
        versions = sorted((root / "build-tools").glob("[0-9]*"),
                          key=lambda entry: tuple(int(n) for n in re.findall(r"\d+", entry.name)), reverse=True)
        for version in versions:
            candidates.extend(path for name in executable_names
                              if (path := version / (name + suffix)).is_file())
    return list(dict.fromkeys(candidates))


def inspect_apk(path):
    if (path.suffix.lower() != ".apk" or not path.is_file()
            or not 0 < path.stat().st_size <= MAX_APK_SIZE):
        raise ValueError("请选择不超过 300 MiB 的 APK 文件。")
    try:
        with ZipFile(path) as archive:
            manifest = archive.getinfo("AndroidManifest.xml")
            if manifest.is_dir() or not manifest.file_size or manifest.flag_bits & 1:
                raise ValueError("APK 的 AndroidManifest.xml 无效。")
    except (BadZipFile, KeyError) as error:
        raise ValueError("该文件不是包含 AndroidManifest.xml 的有效 APK。") from error

    tools = badging_tools()
    if not tools:
        raise device.DeviceError("安装电脑缺少 Android SDK Build-Tools，请安装 aapt 或 aapt2 后重试。")
    for tool in tools:
        try:
            result = subprocess.run(
                [str(tool), "dump", "badging", str(path)], capture_output=True, timeout=15,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except subprocess.TimeoutExpired as error:
            raise device.DeviceError("读取 APK 信息超时。") from error
        except OSError:
            continue
        if result.returncode:
            continue
        badging = result.stdout.decode("utf-8", "replace")
        package = re.search(r"^package:\s+name='([^']+)'", badging, re.MULTILINE)
        launcher = re.search(r"^launchable-activity:\s+name='([^']+)'", badging, re.MULTILINE)
        if not package or not PACKAGE.fullmatch(package[1]):
            raise ValueError("无法识别 APK 的应用包名。")
        if not launcher or not ACTIVITY.fullmatch(launcher[1]):
            raise ValueError("APK 未声明有效的启动 Activity，请使用可独立启动的完整 APK。")
        activity = launcher[1]
        if activity.startswith("."):
            activity = package[1] + activity
        elif "." not in activity:
            activity = f"{package[1]}.{activity}"
        return {"appPackage": package[1], "appActivity": activity}
    raise device.DeviceError("无法读取 APK 信息，请确认文件完整并检查 Android SDK Build-Tools。")


def install_apk(path, serial, cancelled=None, *, expected_package=""):
    check_serial(serial)
    path = Path(path).resolve()
    if cancelled and cancelled():
        raise device.DeviceError("APK 安装已取消。")
    profile = inspect_apk(path)
    if expected_package and expected_package != profile["appPackage"]:
        raise ValueError(f"APK 属于 {profile['appPackage']}，当前项目使用 {expected_package}。请切换到对应项目或新建项目。")
    device.select_device(serial)
    if cancelled and cancelled():
        raise device.DeviceError("APK 安装已取消。")
    try:
        output = device.adb("install", "-r", str(path), serial=serial, timeout=APK_INSTALL_TIMEOUT)
    except device.DeviceError as error:
        raise device.DeviceError(str(error).replace(str(path), "APK")) from None
    message = output.decode("utf-8", "replace").strip()
    if not re.search(r"^\s*Success\s*$", message, re.MULTILINE):
        raise device.DeviceError(message.replace(str(path), "APK")[-500:] or "设备没有确认 APK 安装成功。")
    return profile


@dataclass
class Transfer:
    path: Path
    serial: str
    size: int
    touched: float
    received: int = 0
    installing: bool = False


class ApkTransfers:
    """Write sequential chunks to private files on the installation computer."""

    def __init__(self):
        self.lock = threading.Lock()
        self.transfers = {}
        self.closed = False

    def remove(self, key):
        self.transfers.pop(key).path.unlink(missing_ok=True)

    def expire(self, now):
        for key, transfer in list(self.transfers.items()):
            if not transfer.installing and now - transfer.touched > TRANSFER_EXPIRY:
                self.remove(key)

    def close(self):
        with self.lock:
            self.closed = True
            for key, transfer in list(self.transfers.items()):
                if not transfer.installing:
                    self.remove(key)

    def execute(self, arguments, stopped):
        key, action, serial = (arguments.get(name) for name in ("key", "action", "serial"))
        if not isinstance(key, str) or not TRANSFER_KEY.fullmatch(key):
            raise ValueError("APK 传输编号无效。")
        check_serial(serial)
        chunk = None
        if action == "chunk":
            encoded = arguments.get("data")
            if not isinstance(encoded, str) or not 0 < len(encoded) <= ((APK_CHUNK_SIZE + 2) // 3) * 4:
                raise ValueError("APK 数据块大小无效。")
            try:
                chunk = base64.b64decode(encoded, validate=True)
            except (ValueError, binascii.Error) as error:
                raise ValueError("APK 数据块格式无效。") from error
            if not 0 < len(chunk) <= APK_CHUNK_SIZE:
                raise ValueError("APK 数据块大小无效。")

        with self.lock:
            if self.closed:
                raise device.DeviceError("设备连接器已关闭。")
            now = time.monotonic()
            self.expire(now)
            transfer = self.transfers.get(key)
            if transfer is not None and transfer.serial != serial:
                raise ValueError("APK 传输设备与原设备不一致。")
            if action == "discard":
                if transfer is not None and not transfer.installing:
                    self.remove(key)
                return {}
            if stopped.is_set():
                raise device.DeviceError("APK 安装已取消。")
            if action == "begin":
                size = arguments.get("size")
                if type(size) is not int or not 0 < size <= MAX_APK_SIZE:
                    raise ValueError("请选择不超过 300 MiB 的 APK 文件。")
                if transfer is not None:
                    raise ValueError("APK 传输已开始。")
                if len(self.transfers) >= 4 or sum(item.size for item in self.transfers.values()) + size > MAX_APK_SIZE:
                    raise device.DeviceError("设备连接器正接收其他 APK，请稍后再试。")
                with NamedTemporaryFile(prefix="km-workbench-", suffix=".apk", delete=False) as dist:
                    self.transfers[key] = Transfer(Path(dist.name), serial, size, now)
                return {"received": 0}
            if transfer is None or transfer.installing:
                raise ValueError("没有可用的 APK 传输，请重新上传。")
            if action == "chunk":
                offset = arguments.get("offset")
                if type(offset) is not int or offset != transfer.received or offset + len(chunk) > transfer.size:
                    raise ValueError("APK 数据块的位置或长度不正确，请重新上传。")
                try:
                    with transfer.path.open("ab") as dist:
                        dist.write(chunk)
                except OSError:
                    self.remove(key)
                    raise
                transfer.received += len(chunk)
                transfer.touched = now
                return {"received": transfer.received}
            if action != "install":
                raise ValueError("不支持的 APK 传输操作。")
            if transfer.received != transfer.size:
                raise ValueError("APK 尚未传输完成。")
            expected_package = arguments.get("expectedPackage", "")
            if not isinstance(expected_package, str) or (expected_package and not PACKAGE.fullmatch(expected_package)):
                raise ValueError("当前项目的 Android 包名无效。")
            transfer.installing = True

        try:
            return install_apk(transfer.path, serial, stopped.is_set, expected_package=expected_package)
        finally:
            with self.lock:
                self.remove(key)
