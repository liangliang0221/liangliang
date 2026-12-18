"""Manage an Appium process started by this workbench."""

import ipaddress
import json
import os
import shutil
import socket
import subprocess
import time
from pathlib import Path

try:
    import psutil
except ImportError:
    psutil = None

import device


def server_command():
    executable = shutil.which("appium")
    if executable and (os.name != "nt" or Path(executable).suffix.lower() == ".exe"):
        return [executable]

    node = shutil.which("node")
    if not node:
        return None
    directories = []
    if executable:
        directories.append(Path(executable).parent / "node_modules" / "appium")
    if appdata := os.environ.get("APPDATA"):
        directories.append(Path(appdata) / "npm" / "node_modules" / "appium")
    for variable in ("ProgramFiles", "ProgramFiles(x86)"):
        if value := os.environ.get(variable):
            root = Path(value)
            directories.extend((root / "nodejs" / "node_modules" / "appium",
                                root / "Appium" / "resources" / "app" / "node_modules" / "appium"))
    for directory in directories:
        try:
            package = json.loads((directory / "package.json").read_text(encoding="utf-8-sig"))
            binaries = package["bin"]
            entry = (directory / (binaries if isinstance(binaries, str) else binaries["appium"])).resolve()
            if entry.is_relative_to(directory.resolve()) and entry.is_file():
                return [node, str(entry)]
        except (OSError, KeyError, ValueError, TypeError):
            continue
    return None


def local_host(host):
    if host == "localhost":
        return "127.0.0.1"
    try:
        address = ipaddress.ip_address(host)
        return host if address.is_loopback else None
    except ValueError:
        return None


def port_open(host, port):
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except OSError:
        return False


def managed_address(config):
    host = local_host(config["ip"])
    try:
        port = int(config["port"])
    except ValueError:
        return None
    return (host, port) if host and 1 <= port <= 65535 else None


class AppiumService:
    def __init__(self, log_path, *, process_file=None, working_directory=None):
        self.log_path = log_path
        self.working_directory = working_directory if working_directory is not None else device.PROJECT
        self.process_file = process_file if psutil is not None else None
        self.process = None
        self.endpoint = None
        if self.process_file:
            try:
                record = json.loads(self.process_file.read_text(encoding="utf-8"))
                process = psutil.Process(record["pid"])
                if process.create_time() == record["created"] and managed_address(record["endpoint"]):
                    self.process, self.endpoint = process, record["endpoint"]
            except (OSError, ValueError, KeyError, TypeError, psutil.Error):
                pass

    def running(self):
        if self.process is None:
            return False
        if isinstance(self.process, subprocess.Popen):
            return self.process.poll() is None
        try:
            return self.process.is_running() and self.process.status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            return False

    def status(self, config=None):
        config = config or device.settings()
        address = managed_address(config)
        managed = self.running()
        own_endpoint = managed and managed_address(self.endpoint) == address
        health = device.appium_status(config)
        if own_endpoint:
            state = "running" if health["ready"] else "starting"
        elif health["ready"]:
            state = "external"
        elif address and port_open(*address):
            state = "occupied"
        elif managed:
            state = "other"
        else:
            state = "stopped"
        return {
            **health, "state": state, "canStart": bool(address and state == "stopped"), "canStop": own_endpoint,
            "logPath": str(self.log_path) if self.log_path.is_file() else "",
        }

    def start(self, config=None):
        config = config or device.settings()
        address = managed_address(config)
        if not address:
            raise device.DeviceError("请在项目配置中填写本机 Appium 地址和有效端口。")
        host, port = address
        current = self.status(config)
        if current["ready"] or current["canStop"]:
            return current
        if current["state"] == "occupied":
            raise device.DeviceError(f"端口 {port} 已被占用。请检查该端口上的服务。")
        if current["state"] == "other":
            raise device.DeviceError("工作台已在其他端口启动 Appium，请先在对应项目关闭它。")
        command = server_command()
        if command is None:
            raise device.DeviceError("找不到 Appium。请安装 Appium 到 PATH，或安装 Windows 版 Appium。")

        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.log_path.open("wb") as log:
            try:
                process = subprocess.Popen(
                    [*command, "--address", host, "--port", str(port), "--base-path", "/wd/hub", "--log-no-colors"],
                    cwd=self.working_directory, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except OSError as error:
                code = getattr(error, "winerror", None) or error.errno
                details = f"系统错误 {code}：{error.strerror}" if code else str(error)
                log.write(f"Appium 启动失败：{details}\n工作目录：{self.working_directory}\n".encode("utf-8"))
                raise device.DeviceError(f"无法启动 Appium（{details}）。日志位置：{self.log_path}") from error
        self.endpoint, self.process = {"ip": host, "port": str(port)}, process
        if self.process_file:
            record_path = self.process_file.with_suffix(".tmp")
            try:
                record = {"pid": process.pid, "created": psutil.Process(process.pid).create_time(),
                          "endpoint": self.endpoint}
                record_path.write_text(json.dumps(record), encoding="utf-8")
                record_path.replace(self.process_file)
            except (OSError, psutil.Error) as error:
                self.close()
                raise device.DeviceError("无法记录 Appium 进程，请检查工作台数据目录。") from error
            finally:
                record_path.unlink(missing_ok=True)
        deadline = time.monotonic() + 20
        while process.poll() is None and time.monotonic() < deadline:
            if device.appium_status(config)["ready"] and process.poll() is None:
                return self.status(config)
            time.sleep(0.3)
        exit_code = process.poll()
        self.close()
        reason = "未能在 20 秒内就绪" if exit_code is None else f"启动进程已退出（{exit_code}）"
        raise device.DeviceError(f"Appium {reason}。日志位置：{self.log_path}")

    def stop(self, config=None):
        current = self.status(config)
        if not current["canStop"]:
            if current["state"] == "external":
                raise device.DeviceError("Appium 由其他程序启动，请在启动它的程序中关闭。")
            return current
        self.close()
        return self.status(config)

    def close(self):
        process = self.process
        if self.running():
            timeout = subprocess.TimeoutExpired if isinstance(process, subprocess.Popen) else psutil.TimeoutExpired
            exited = (ProcessLookupError, psutil.NoSuchProcess) if psutil is not None else (ProcessLookupError,)
            try:
                process.terminate()
                try:
                    process.wait(timeout=4)
                except timeout:
                    process.kill()
                    process.wait(timeout=2)
            except exited:
                pass
        if process is not None and self.process_file:
            self.process_file.unlink(missing_ok=True)
        self.process = None
        self.endpoint = None
