"""HTTP application for the Android automation workbench."""

import argparse
import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import ssl
import subprocess
import threading
import time
import traceback
import webbrowser
from contextlib import closing
from functools import partial
from io import BytesIO
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
from pathlib import Path
from socketserver import TCPServer
from urllib.parse import parse_qs, quote, urlsplit
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import device
from app_navigation import Navigation
import case_conversion
from codex_token import CodexCapabilityError, CodexTimeoutError, CodexToken, default_model, validate_api_base
import project_files
import project_knowledge
import requirement_cases
import requirement_review
from appium_service import AppiumService
from engine import Engine, STATUS_LABELS, case_versions, csv_report, environment, safe_batch
from run_reports import RUN_SCREENSHOT, corrected_run, load_results, mask_input, report_summary, summarize
from stations import Stations
from store import Store, now


STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/workspace-theme.css": ("workspace-theme.css", "text/css; charset=utf-8"),
    "/feature-theme.css": ("feature-theme.css", "text/css; charset=utf-8"),
    "/login-theme.css": ("login-theme.css", "text/css; charset=utf-8"),
    "/login-straw-hat-crew.webp": ("login-straw-hat-crew.webp", "image/webp"),
    "/crew-emblem-1.webp": ("crew-emblem-1.webp", "image/webp"),
    "/crew-emblem-2.webp": ("crew-emblem-2.webp", "image/webp"),
    "/crew-emblem-3.webp": ("crew-emblem-3.webp", "image/webp"),
    "/crew-emblem-4.webp": ("crew-emblem-4.webp", "image/webp"),
    "/crew-emblem-5.webp": ("crew-emblem-5.webp", "image/webp"),
    "/crew-emblem-6.webp": ("crew-emblem-6.webp", "image/webp"),
    "/crew-emblem-7.webp": ("crew-emblem-7.webp", "image/webp"),
    "/crew-emblem-8.webp": ("crew-emblem-8.webp", "image/webp"),
    "/crew-emblem-9.webp": ("crew-emblem-9.webp", "image/webp"),
    "/requirement-review.css": ("requirement-review.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/requirements.js": ("requirements.js", "text/javascript; charset=utf-8"),
    "/smart-cases.js": ("smart-cases.js", "text/javascript; charset=utf-8"),
    "/conversions.js": ("conversions.js", "text/javascript; charset=utf-8"),
    "/requirement-review.js": ("requirement-review.js", "text/javascript; charset=utf-8"),
}
ID = r"[a-f0-9]{32}"
FILE_ID = f"file-{ID}"
PROJECT_ID = f"(?:huange|{ID})"
ARCHIVE = project_files.ARCHIVE_ID
REQUIREMENT_ARCHIVE_TITLE = fr"/api/requirements/archives/({PROJECT_ID})/({ARCHIVE})/title"
ARCHIVE_ORGANIZER = fr"/api/archive-organizer/(manual|execution)/({PROJECT_ID})"
REQUIREMENT_REVIEWS = fr"/api/requirement-reviews/({PROJECT_ID})"
PROJECT_REVIEW_PDF = fr"{REQUIREMENT_REVIEWS}/pdf"
PROJECT_REVIEW_MATERIALS = fr"{REQUIREMENT_REVIEWS}/materials"
REQUIREMENT_REVIEW_PDF = "/api/requirement-reviews/pdf"
ARCHIVE_DOCUMENT_LIMIT = 12 * 1024 * 1024
CONVERSION_MODELS = ("gpt-6.2-astra", "gpt-6.2-sol")
CONVERSION_EFFORTS = ("max", "xhigh", "high")
ROLES = ("admin", "tester", "viewer")
CONNECTOR_VERSION = (device.ROOT / "connector-version.txt").read_text(encoding="ascii").strip()
if not re.fullmatch(r"V[0-9]+\.[0-9]", CONNECTOR_VERSION):
    raise ValueError("连接器版本格式应为 V主版本.小版本，小版本为一位数字。")
CONNECTOR_FILES = (
    "connect-device.cmd", "install-test-dependencies.cmd", "connector_bootstrap.py", "connect_device.py", "device.py", "appium_service.py",
    "engine.py", "project_files.py", "run_reports.py", "store.py", "yaml_case.py", "workbench_pytest.py",
    "apk_install.py", "failure_evidence.py", "requirements.txt",
)
CONNECTOR_PROJECT_FILES = ("pytest.ini", "requirements.txt", "config/activity.yaml", "config/activitys.yaml")
CONNECTOR_PROJECT_MODULES = ("common", "conftest", "testcase")
LAN_192_NETWORK = IPv4Network("192.168.0.0/16")
PRIVATE_NETWORKS = (IPv4Network("10.0.0.0/8"), IPv4Network("172.16.0.0/12"), LAN_192_NETWORK)

SHARED_READS = re.compile(
    fr"/api/(?:library|projects/{PROJECT_ID}/(?:navigation|knowledge)|requirements/(?:options|huange-navigation|archives/{PROJECT_ID}|"
    fr"(?:review|preview)/{PROJECT_ID}/{ARCHIVE}|"
    fr"files/{PROJECT_ID}/{ARCHIVE}/(?:test-cases\.(?:xlsx|json)|review-[1-9][0-9]*\.json))|"
    fr"runs(?:/export|/{ID}(?:/(?:report|summary|log-preview|{RUN_SCREENSHOT}))?)?)"
)
TESTER_READS = re.compile(
    fr"/api/(?:environment|devices(?:/virtual)?|device-connection(?:/download)?|appium/job|projects/{PROJECT_ID}/execution|"
    fr"requirements/(?:codex|template|generation/{PROJECT_ID})|"
    fr"yaml-files(?:/{FILE_ID})?|library/{FILE_ID}|conversions(?:/job|/{PROJECT_ID}/{ARCHIVE})?|runs/{ID}/log)"
)
TESTER_WRITES = re.compile(
    fr"/api/(?:projects/{PROJECT_ID}/navigation|requirements/(?:generate|(?:review|preview)/{PROJECT_ID}/{ARCHIVE})|"
    fr"devices/current-page|device-connection|smart-cases/step|appium/(?:start|stop)|library|yaml-files/{FILE_ID}|"
    fr"conversions/(?:job/{ID}|{PROJECT_ID}/{ARCHIVE})|runs(?:/{ID}/(?:cancel|stop|retry|retry-failed))?)|"
    fr"{REQUIREMENT_ARCHIVE_TITLE}"
)


class HTTPError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def field(data, key, limit, required=False):
    value = data.get(key, "")
    if not isinstance(value, str):
        raise ValueError("表单字段格式有误。")
    value = value.strip()
    if len(value) > limit or (required and not value):
        raise ValueError(f"请填写必填字段并检查长度（最多 {limit} 个字符）。")
    return value


def password_hash(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


def read_password(data, key="password"):
    password = data.get(key)
    if not isinstance(password, str) or not 8 <= len(password) <= 128:
        raise ValueError("请输入 8 到 128 个字符的密码。")
    return password


def password_fields(password):
    salt = secrets.token_hex(16)
    return salt, password_hash(password, salt)


def allowed(role, method, path):
    if role == "admin":
        return True
    if method == "POST" and path == "/api/logout":
        return True
    if role == "tester":
        if method in ("GET", "POST") and re.fullmatch(REQUIREMENT_REVIEWS, path):
            return True
        if method == "POST" and (path == REQUIREMENT_REVIEW_PDF or re.fullmatch(PROJECT_REVIEW_PDF, path)
                                 or re.fullmatch(PROJECT_REVIEW_MATERIALS, path)):
            return True
    if method == "GET":
        return bool(SHARED_READS.fullmatch(path) or re.fullmatch(fr"{ARCHIVE_ORGANIZER}(?:/document/{ID})?", path)
                    or (role == "tester" and TESTER_READS.fullmatch(path)))
    if role == "tester" and method == "POST" and re.fullmatch(ARCHIVE_ORGANIZER, path):
        return True
    return method == "POST" and role == "tester" and bool(TESTER_WRITES.fullmatch(path))


def lan_interface(value):
    try:
        if "/" not in value:
            raise ValueError
        interface = IPv4Interface(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("请输入测试机 IPv4 地址和网段前缀，例如 192.168.1.20/24。") from error
    if not any(interface.network.subnet_of(network) for network in PRIVATE_NETWORKS):
        raise argparse.ArgumentTypeError("请选择私有 IPv4 局域网网段。")
    if interface.network.num_addresses < 4 or interface.ip in (interface.network.network_address, interface.network.broadcast_address):
        raise argparse.ArgumentTypeError("请输入可供同网段设备访问的测试机 IPv4 地址。")
    return interface


def lan_interfaces():
    if os.name != "nt":
        return {}
    try:
        result = subprocess.run(["route", "print", "-4"], capture_output=True, text=True,
                                errors="replace", timeout=4, check=True,
                                creationflags=subprocess.CREATE_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return {}
    interfaces = {}
    for line in result.stdout.splitlines():
        columns = line.split()
        if len(columns) < 5 or not columns[-1].isdigit():
            continue
        destination, mask = columns[:2]
        address = columns[-2]
        gateway = columns[2]
        if gateway[0].isdigit():
            continue
        try:
            interface = lan_interface(f"{address}/{mask}")
        except argparse.ArgumentTypeError:
            continue
        if str(interface.network.network_address) != destination:
            continue
        current = interfaces.get(address)
        if current is None or interface.network.prefixlen > current.network.prefixlen:
            interfaces[address] = interface
    return interfaces


def lan_access_network(interface):
    if interface.ip in LAN_192_NETWORK:
        return LAN_192_NETWORK
    return interface.network


class WorkbenchListener(ThreadingHTTPServer):
    def __init__(self, port, *, lan=None, tls=None, app=None):
        self.app = self if app is None else app
        self.bind_ip = str(lan.ip) if lan else "127.0.0.1"
        self.lan_network = lan.network if lan else None
        self.scheme = "https" if tls else "http"
        self.accepting = True
        super().__init__((self.bind_ip, port), Handler)
        default_port = 443 if tls else 80
        suffix = "" if self.server_port == default_port else f":{self.server_port}"
        self.url = f"{self.scheme}://{self.bind_ip}{suffix}"
        self.hosts = {f"{self.bind_ip}{suffix}", f"{self.bind_ip}:{self.server_port}"}
        if lan is None:
            self.hosts.update({f"localhost{suffix}", f"localhost:{self.server_port}"})
        if tls:
            self.socket = tls.wrap_socket(self.socket, server_side=True, do_handshake_on_connect=False)

    def server_bind(self):
        # This listener uses an explicit IP and does not need reverse DNS during startup.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address

    def verify_request(self, request, client_address):
        # Use the TCP peer address so request headers cannot widen the allowed subnet.
        return self.accepting and (self.lan_network is None or IPv4Address(client_address[0]) in self.lan_network)


class Workbench(WorkbenchListener):
    def __init__(self, port, runtime, *, lan=None, tls=None):
        self.lan_lock = threading.Lock()
        self.lan_listener = None
        super().__init__(port, lan=lan, tls=tls)
        self.tls = tls
        self.store = Store(runtime / "workbench.sqlite3", default_project=requirement_cases.HUANGE)
        self.connector_project_config = runtime / "connector-project-path.txt"
        self.codex = CodexToken(runtime)
        self.conversion_vision_service = runtime / "conversion-vision-service.txt"
        self.codex_settings_lock = threading.Lock()
        self.store.recover()
        for folder in (project_files.MANUAL_DIR, project_files.YAML_DIR, project_files.REPORT_DIR):
            project_files.project_path(folder).mkdir(parents=True, exist_ok=True)
        self.stations = Stations()
        self.engine = Engine(self.store, runtime, self.stations)
        self.project_navigation_lock = threading.Lock()
        self.appium = AppiumService(project_files.project_path(f"{project_files.REPORT_DIR}/appium.log"),
                                    process_file=runtime / "appium-process.json")
        self.appium_job = None
        self.appium_job_lock = threading.Lock()
        self.library_lock = threading.Lock()
        self.conversion_lock = threading.Lock()
        self.conversion_jobs = {}
        self.run_files_lock = threading.Lock()
        self.auth_lock = threading.Lock()
        self.environment_lock = threading.Lock()
        self.environment_cache = (0, None)
        self.next_login = 0
        self.engine.worker.start()

    def lan_status(self, interfaces):
        listener = self.lan_listener
        return {
            "enabled": listener is not None,
            "url": listener.url if listener else "",
            "network": str(listener.lan_network) if listener else "",
            "interfaces": [{"address": address, "network": str(lan_access_network(interface))}
                           for address, interface in interfaces.items()],
        }

    def set_lan(self, enabled, interface):
        if not enabled:
            self.close_lan()
            return
        interface = IPv4Interface((interface.ip, lan_access_network(interface).prefixlen))
        if self.lan_listener:
            if self.lan_listener.bind_ip == str(interface.ip) and self.lan_listener.lan_network == interface.network:
                return
            raise HTTPError(409, "请先关闭局域网访问，再切换网卡。")
        try:
            listener = WorkbenchListener(self.server_port, lan=interface, tls=self.tls, app=self)
        except OSError as error:
            raise HTTPError(409, "无法开启局域网访问。请确认网卡仍在线，且该地址的工作台端口未被占用。") from error
        try:
            threading.Thread(target=listener.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        except RuntimeError:
            listener.server_close()
            raise
        self.lan_listener = listener

    def close_lan(self):
        listener = self.lan_listener
        if listener:
            listener.accepting = False
            listener.shutdown()
            listener.server_close()
            self.lan_listener = None

    def server_close(self):
        with self.lan_lock:
            self.close_lan()
        super().server_close()

    def get_environment(self, refresh, profile=None):
        with self.environment_lock:
            cached_at, data = self.environment_cache
            if refresh or data is None or time.monotonic() - cached_at > 8:
                data = environment()
                self.environment_cache = (time.monotonic(), data)
        return {**data, "appium": self.appium.status(profile), "profile": profile}

    def connector_package(self):
        package = BytesIO()
        try:
            configured = self.connector_project_config.read_text(encoding="utf-8-sig").strip()
        except FileNotFoundError:
            configured = ""
        project = configured or (str(device.PROJECT) if (device.PROJECT / "pytest.ini").is_file() else "")
        files = self.connector_project_files(project) if project else []
        wheelhouse = device.ROOT / "connector-wheels" / CONNECTOR_VERSION
        if not wheelhouse.is_dir():
            wheelhouse = self.store.path.parent / ("connector-wheels-" + CONNECTOR_VERSION.lower())
        with ZipFile(package, "w", compression=ZIP_DEFLATED) as archive:
            for name in CONNECTOR_FILES:
                archive.write(device.ROOT / name, f"automation-workbench/{name}")
            archive.writestr("automation-workbench/connector-version.txt", CONNECTOR_VERSION + "\n")
            for path, name in files:
                archive.write(path, f"KM_PytestAuto/{name}")
            if files:
                archive.writestr("KM_PytestAuto/log/", "")
                for wheel in sorted(wheelhouse.glob("*.whl")):
                    if wheel.is_file() and not wheel.is_symlink():
                        archive.write(wheel, f"automation-workbench/wheelhouse/{wheel.name}", compress_type=ZIP_STORED)
        return package.getvalue()

    @staticmethod
    def connector_project_files(configured):
        project = Path(configured)
        if not project.is_absolute() or not project.is_dir():
            raise HTTPError(409, "后台配置的连接器测试框架目录不可用，请联系管理员。")
        paths = [project / name for name in CONNECTOR_PROJECT_FILES]
        for directory in CONNECTOR_PROJECT_MODULES:
            paths.extend((project / directory).rglob("*.py"))
        files = [(path, path.relative_to(project).as_posix()) for path in paths
                 if path.is_file() and project_files.within(path, project)]
        required = {"pytest.ini", "requirements.txt", "config/activity.yaml",
                    "common/GetDriver.py", "common/Operate.py", "common/ReadFile.py"}
        if required - {name for _, name in files}:
            raise HTTPError(409, "后台的测试框架文件不完整，请联系管理员。")
        return files

    def change_appium(self, action, profile, station):
        with (station.appium_lock if station else self.engine.appium_lock):
            station_id = station.id if station else None
            if action == "stop" and self.store.active_appium_run(station_id):
                raise HTTPError(409, "这台电脑还有 Appium 用例正在执行或排队，请先完成或取消相关批次。")
            if station:
                return station.call("appium", action=action, profile=profile, timeout=35)
            return (self.appium.start if action == "start" else self.appium.stop)(profile)

    def run_appium_job(self, job, profile, station):
        try:
            appium = self.change_appium(job["action"], profile, station)
            result = {"status": "completed", "appium": appium}
        except (HTTPError, ValueError, device.DeviceError) as error:
            result = {"status": "failed", "error": str(error)}
        except Exception:
            traceback.print_exc()
            result = {"status": "failed", "error": "后台未能完成 Appium 操作，请查看启动窗口。"}
        with self.appium_job_lock:
            job.update(result)

    def start_requirement_generation(self, project, data):
        project_id = project["id"]
        job, started = self.store.start_requirement_generation(project_id, uuid4().hex)
        if started:
            worker = threading.Thread(target=self.generate_requirements, args=(project, job["id"], data), daemon=True)
            try:
                worker.start()
            except RuntimeError:
                self.store.finish_requirement_generation(project_id, job["id"], error="无法启动生成任务，请重试。")
                return self.store.get_requirement_generation(project_id)
        return job

    def navigation_document(self, project):
        saved = self.store.navigation_file(project["id"])
        if saved is not None:
            return saved
        fallback = requirement_cases.project_navigation(project)
        if not fallback:
            return None
        filename = requirement_cases.public_project(project)["navigationFile"] or "navigation.md"
        return {"filename": filename, "content": fallback}

    def start_requirement_review(self, user_id, project, source):
        project_id = project["id"]
        job_id = uuid4().hex
        job, started = self.store.start_requirement_review(user_id, project_id, job_id)
        if not started:
            return job
        worker = threading.Thread(target=self.run_requirement_review,
                                  args=(user_id, project, job_id, source), daemon=True)
        try:
            worker.start()
        except RuntimeError:
            self.store.finish_requirement_review(user_id, project_id, job_id, error="无法启动评审任务，请重试。")
            return self.store.get_requirement_review(user_id, project_id)
        return job

    def run_requirement_review(self, user_id, project, job_id, source):
        project_id = project["id"]
        try:
            navigation = (self.navigation_document(project) or {}).get("content", "")
            knowledge_lookup = partial(project_knowledge.context, self.store.project_knowledge(project_id))
            model_profile = self.codex.read()

            def decide(prompt, schema, images=()):
                try:
                    return self.codex.request(prompt, images, schema, model_profile, timeout=150)
                except CodexTimeoutError as error:
                    stage = "读取 PDF 页面" if images else "分析需求或汇总结果"
                    raise CodexTimeoutError(f"{stage}时模型服务响应超时。请检查模型连接后重新提交评审。") from error

            if isinstance(source, bytes):
                with closing(requirement_cases.review_pdf_pages(source)) as pages:
                    result = requirement_review.review_pdf(pages, project["name"], navigation, decide,
                                                           knowledge_lookup=knowledge_lookup)
            elif isinstance(source, tuple):
                text, documents = source
                result = requirement_review.review_materials(text, documents, project["name"], navigation, decide,
                                                             knowledge_lookup=knowledge_lookup)
            else:
                result = requirement_review.review(source, project["name"], navigation, decide,
                                                   knowledge_lookup=knowledge_lookup)
        except ValueError as error:
            self.store.finish_requirement_review(user_id, project_id, job_id, error=str(error))
        except Exception:
            self.store.finish_requirement_review(user_id, project_id, job_id, error="评审任务出错，请稍后重试。")
        else:
            self.store.finish_requirement_review(user_id, project_id, job_id, result=result)

    def generate_requirements(self, project, job_id, data):
        try:
            knowledge_lookup = partial(project_knowledge.context, self.store.project_knowledge(project["id"]))
            result = requirement_cases.generate(data, project, codex=self.codex, knowledge_lookup=knowledge_lookup)
            with self.library_lock:
                result = project_files.archive_cases(project, result)
                result.pop("workbook", None)
                self.store.finish_requirement_generation(project["id"], job_id, result=result)
        except ValueError as error:
            self.store.finish_requirement_generation(project["id"], job_id, error=str(error))
        except Exception:
            traceback.print_exc()
            self.store.finish_requirement_generation(project["id"], job_id, error="生成任务出错，请查看启动窗口。")

    def run_conversion(self, job, profile, station, lock):
        try:
            with device.use_station(station):
                return self.convert_on_device(job, profile, station)
        finally:
            lock.release()

    def conversion_vision_enabled(self, profile):
        if profile.get("kind") != "api" or not profile.get("baseUrl"):
            return False
        try:
            approved = self.conversion_vision_service.read_text(encoding="utf-8").strip()
            return approved == validate_api_base(profile["baseUrl"])
        except (OSError, ValueError):
            return False

    def conversion_decider(self, job, profile, *, use_images=False):
        configured = profile.get("model") or default_model()
        models = tuple(dict.fromkeys(model for model in (*CONVERSION_MODELS, configured) if model))
        selected = None
        calls = 0
        visual_calls = 0

        def request(model, effort, prompt, schema, images):
            nonlocal calls, visual_calls
            if not use_images:
                images = ()
            calls += 1
            job.update(model=model, reasoningEffort=effort, modelCalls=calls)
            result = self.codex.request(prompt, images, schema, {**profile, "model": model},
                                        timeout=150, reasoning_effort=effort)
            if images:
                visual_calls += 1
                job.update(visualCalls=visual_calls)
            return result

        def decide(prompt, schema, images=()):
            nonlocal selected
            if selected:
                return request(*selected, prompt, schema, images)
            last_error = None
            for model in models:
                for effort in CONVERSION_EFFORTS:
                    if job.cancelled.is_set():
                        raise ValueError("已取消转换。")
                    try:
                        result = request(model, effort, prompt, schema, images)
                    except CodexCapabilityError as error:
                        last_error = error
                        if error.capability == "model":
                            break
                    else:
                        selected = model, effort
                        if selected != (models[0], CONVERSION_EFFORTS[0]):
                            job.update(modelNote="已选用当前连接支持的最高可用推理配置。")
                        return result
            raise last_error

        return decide

    def convert_on_device(self, job, profile, station):
        outcome = {"status": "failed", "message": "转换未完成。"}
        try:
            device.select_device(job.serial)
            device.installed_app(job.serial, profile["appPackage"])
            navigation = None
            project_id = profile["projectId"]
            project = self.store.get_project(project_id)
            try:
                reference = self.navigation_document(project)
                if reference:
                    navigation = Navigation(reference["content"])
                    if navigation.entries:
                        job.update(navigationFile=reference["filename"])
                    else:
                        job.update(navigationMessage="导航文件中没有可识别的功能路径。")
            except (OSError, UnicodeError):
                job.update(navigationMessage="暂时无法读取当前项目的功能导航文件。")
            with self.library_lock:
                existing = case_conversion.existing_conversion(project_id, job.source["id"])
                target = project_files.project_path(existing["source"]) if existing else None
                original = target.read_bytes() if target else None
            previous = project_files.read_yaml(original.decode("utf-8-sig")) if original is not None else None
            if previous and not isinstance(previous["workbench"].get("captureStages"), dict):
                if existing["origin"].get("reviewVersion") != job.source["origin"]["reviewVersion"]:
                    previous = None
            model_profile = self.codex.read()
            use_images = self.conversion_vision_enabled(model_profile)
            knowledge = self.store.project_knowledge(project_id)
            with device.hierarchy_reader(job.serial) as read_page:
                flow = case_conversion.PhoneFlow(
                    job.serial, profile, navigation, self.conversion_decider(job, model_profile, use_images=use_images),
                    read_page=read_page, read_screen=device.screenshot if use_images else None,
                    knowledge_lookup=partial(project_knowledge.context, knowledge) if knowledge else None,
                )
                steps = job.run(flow, station, previous)
            if steps is None or job.cancelled.is_set():
                outcome = {"status": "cancelled", "message": "已取消转换。"}
            elif existing and (read_error := job.snapshot().get("pageReadError")):
                outcome = {"status": "failed", "message": read_error + "，原 YAML 已保留。"}
            elif not job.snapshot().get("capturedCount"):
                detail = steps[0]["path"] if steps else "模型未确认任何可采集的元素或动作。"
                outcome = {"status": "failed", "message": detail}
            else:
                job.update(activity="正在等待保存 YAML")
                with self.library_lock:
                    source = job.source
                    current = self.conversion_source(project_id, source["id"])
                    if current["revision"] != source["revision"]:
                        raise ValueError("转换期间归档已更新，请核对最新用例后重新转换。")
                    if target and (not target.is_file() or target.is_symlink() or target.read_bytes() != original):
                        raise ValueError("转换期间 YAML 已被修改或删除，请重新开始采集。")
                    if existing and self.store.active_case_run(existing["id"], existing["source"]):
                        raise ValueError("这份 YAML 正在排队或执行，请在批次结束后重试。")
                    if job.begin_save():
                        saved = case_conversion.generate(source, steps, "device", project_name=profile["projectName"],
                                                         target=target, stage_records=job.stage_records)
                        outcome = {"status": "completed", "file": saved, "message": ""}
        except (HTTPError, ValueError, device.DeviceError) as error:
            outcome = {"status": "failed", "message": str(error)}
        except Exception:
            traceback.print_exc()
            outcome["message"] = "转换出错，请查看工作台运行日志。"
        finally:
            with self.conversion_lock:
                job.finish(outcome)

    def review_batch(self, project_id, batch_id, *, include_deleted=False):
        if self.store.get_project(project_id, include_deleted=include_deleted) is None:
            raise HTTPError(404, "项目不存在。")
        target = project_files.review_path(project_id, batch_id)
        original_path = target.with_name("test-cases.json")
        if not original_path.is_file():
            raise HTTPError(404, "生成结果不存在。")
        original = json.loads(original_path.read_text(encoding="utf-8"))
        current = json.loads(target.read_text(encoding="utf-8")) if target.is_file() else original
        return target, original, current

    def requirement_preview(self, project_id, batch_id):
        target, original, current = self.review_batch(project_id, batch_id)
        path = target.with_name("preview.json")
        if path.is_file():
            saved = json.loads(path.read_text(encoding="utf-8"))
            if saved.get("version", "") == current.get("version", ""):
                current = saved
        if "title" in original and current.get("title") != original["title"]:
            current = {**current, "title": original["title"]}
        return target, original, current

    def conversion_source(self, project_id, archive_id):
        _, original, current = self.requirement_preview(project_id, archive_id)
        if original.get("design") == "standalone":
            raise HTTPError(409, "常规测试用例可逐条执行，请从用例中心查看。本入口需要串联主流程用例。")
        cases = current.get("cases")
        if not isinstance(cases, list) or not all(
                isinstance(case, dict) and {"id", "feature", "coverage", "start", "end", "steps"} <= case.keys()
                and isinstance(case["steps"], list) for case in cases):
            raise ValueError("这份归档的手工用例格式不正确。")
        origin = {"projectId": project_id, "archiveId": archive_id, "reviewVersion": current.get("version", ""),
                  "caseCodes": [case["id"] for case in cases]}
        title = original.get("title") or (requirement_cases.requirement_title("", cases) if cases else archive_id)
        revision_data = [origin["reviewVersion"], current.get("editVersion", ""), title, cases]
        revision = hashlib.sha256(json.dumps(revision_data, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
        return {"id": archive_id, "title": title, "revision": revision,
                "cases": cases, "origin": origin}

class Handler(BaseHTTPRequestHandler):
    timeout = 15

    @property
    def app(self):
        return self.server.app
    def log_message(self, *args):
        pass

    def send(self, value, content_type, status=200, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(value)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        for name, content in (headers or {}).items():
            self.send_header(name, content)
        self.end_headers()
        self.wfile.write(value)

    def json(self, value, status=200, headers=None):
        self.send(json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8", status, headers)

    def body(self, maximum=256000):
        if self.headers.get_content_type() != "application/json":
            raise HTTPError(415, "请求格式错误。")
        length = int(self.headers.get("Content-Length", "0"))
        if length < 1 or length > maximum:
            raise HTTPError(413, "请求数据大小不符合要求。")
        data = json.loads(self.rfile.read(length))
        if not isinstance(data, dict):
            raise ValueError("请求格式错误。")
        return data

    def read_requirement_review_pdf(self):
        if self.headers.get_content_type() != "application/pdf" or self.headers.get("Transfer-Encoding"):
            raise HTTPError(415, "请选择 PDF 文件。")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= requirement_review.MAX_UPLOAD_BYTES:
            raise HTTPError(413, f"PDF 文件大小须在 {requirement_review.MAX_UPLOAD_MB} MB 以内。")
        self.connection.settimeout(30)
        content = self.rfile.read(length)
        if len(content) != length or not content.startswith(b"%PDF-"):
            raise ValueError("无法读取 PDF 文件，请检查文件是否完整。")
        return content

    def import_requirement_review_pdf(self):
        text = requirement_cases.read_document(".pdf", self.read_requirement_review_pdf()).strip()
        if not text:
            raise ValueError("PDF 中没有可提取的文字。扫描版请先做文字识别，再导入或粘贴正文。")
        return self.json({"text": requirement_cases.string(text, requirement_review.MAX_SOURCE, "PDF 正文")})

    def token(self):
        try:
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            value = cookies.get("workbench")
            if value:
                return hashlib.sha256(value.value.encode()).hexdigest()
        except CookieError:
            pass
        return ""

    def session_cookie(self, value, lifetime=""):
        secure = "; Secure" if self.server.scheme == "https" else ""
        return f"workbench={value}; Path=/; HttpOnly; SameSite=Strict{secure}{lifetime}"

    @property
    def uses_host_devices(self):
        return self.server.lan_network is None and self.client_address[0] == self.server.bind_ip

    def station(self, *, required=False):
        if self.uses_host_devices:
            return None
        station = self.app.stations.find(session=self.token())
        if required and (not station or not station.online):
            raise HTTPError(409, "请在「资源与支持」重新连接这台电脑，并保持设备连接器窗口开启。")
        return station

    def can_control_run(self, run):
        if "virtualOwner" in run:
            return self.identity["role"] == "admin" or self.identity["id"] == run["virtualOwner"]
        if "stationId" not in run:
            return self.uses_host_devices
        station = self.station()
        return bool(station and station.online and
                    (run.get("stationOwner"), run.get("stationComputer")) == (station.user_id, station.computer))

    def device_connection(self, method):
        local = self.uses_host_devices
        station = self.station()
        if method == "POST":
            data = self.body(4096)
            action = data.get("action")
            if action == "pair" and not local:
                return self.json({"code": self.app.stations.prepare(self.token(), self.identity["id"]),
                                  "connectorVersion": CONNECTOR_VERSION})
            if action == "disconnect" and not local:
                if station:
                    station.close()
                return self.json({})
            if action == "defaults" and station and station.online:
                project = self.get_project(field(data, "projectId", 32, True))
                serial = field(data, "serial", 150)
                if serial:
                    with device.use_station(station):
                        device.select_device(serial)
                port = field(data, "port", 5, True)
                if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
                    raise ValueError("Appium 端口须为 1 到 65535 的数字。")
                self.app.store.save_station_defaults(station.user_id, station.computer, project["id"],
                                                     {"serial": serial, "port": port})
                return self.json({})
            raise HTTPError(409, "当前连接不支持该操作。")
        if method != "GET":
            raise HTTPError(404, "找不到该页面。")
        return self.json({"local": local, "online": local or bool(station and station.online),
                          "name": station.label if station else "", "pending": bool(station and not station.label)})

    def poll_device_agent(self):
        authorization = self.headers.get("Authorization", "")
        if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{32}", authorization):
            raise HTTPError(401, "请使用网页生成的配对码。")
        station = self.app.stations.find(token=authorization[7:])
        if not station:
            raise HTTPError(401, "配对已失效。")
        with self.app.store.connection() as db:
            owner = db.execute("""SELECT 1 FROM sessions JOIN users ON users.id = sessions.user_id
                WHERE token = ? AND expiry > ? AND enabled = 1 AND role IN ('admin', 'tester')""",
                (station.session, int(time.time()))).fetchone()
        if owner is None:
            station.close()
            raise HTTPError(401, "配对已失效。")
        data = self.body(33 * 1024 * 1024)
        instance = field(data, "instance", 32, True)
        computer = field(data, "computer", 32, True)
        name = field(data, "name", 80, True)
        active = data.get("active")
        results = data.get("results")
        if (not re.fullmatch(ID, instance) or not re.fullmatch(ID, computer)
                or not isinstance(active, list) or len(active) > 4
                or not all(isinstance(item, str) and re.fullmatch(ID, item) for item in active)
                or not isinstance(results, dict) or len(results) > 4):
            raise ValueError("连接器状态格式错误。")
        try:
            state = station.exchange(instance, computer, name, active, results,
                                     supports_inspection=data.get("appInspection") == 2)
        except device.DeviceError as error:
            raise HTTPError(409, str(error)) from error
        return self.json(state)

    def lan_settings(self, method):
        if self.server.lan_network is not None:
            raise HTTPError(403, "请在测试机本机打开工作台管理局域网访问。")
        if method not in ("GET", "POST"):
            raise HTTPError(404, "找不到该页面。")
        data = self.body(4096) if method == "POST" else None
        with self.app.lan_lock:
            interfaces = lan_interfaces()
            if data is not None:
                enabled = data.get("enabled")
                if type(enabled) is not bool:
                    raise ValueError("请选择是否开启局域网访问。")
                interface = interfaces.get(field(data, "address", 15)) if enabled else None
                if enabled and interface is None:
                    raise HTTPError(409, "所选网卡已不可用，请刷新后选择当前网卡。")
                self.app.set_lan(enabled, interface)
            status = self.app.lan_status(interfaces)
        return self.json(status)

    def account(self):
        with self.app.store.connection() as db:
            user = db.execute("""SELECT users.id, username, role FROM sessions
                JOIN users ON users.id = sessions.user_id
                WHERE token = ? AND expiry > ? AND enabled = 1""",
                (self.token(), int(time.time()))).fetchone()
            if user is not None:
                return {"setup": False, **dict(user)}
            exists = db.execute("SELECT 1 FROM users LIMIT 1").fetchone()
        return {"setup": exists is None, "username": None, "role": None}

    def authenticate(self, data, setup):
        username = field(data, "username", 64, True)
        password = read_password(data)
        with self.app.auth_lock, self.app.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if setup:
                if db.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                    raise HTTPError(409, "管理员账号已创建，请直接登录。")
                user_id = db.execute("INSERT INTO users (username, salt, password, role) VALUES (?, ?, ?, 'admin')",
                                     (username, *password_fields(password))).lastrowid
                role = "admin"
            else:
                if time.monotonic() < self.app.next_login:
                    raise HTTPError(429, "请稍后重试。")
                user = db.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
                candidate = password_hash(password, user["salt"] if user else "00" * 16)
                if not user or not hmac.compare_digest(user["password"], candidate) or not user["enabled"]:
                    self.app.next_login = time.monotonic() + 1
                    raise HTTPError(401, "账号或密码有误。")
                user_id, role = user["id"], user["role"]
            raw = secrets.token_urlsafe(32)
            token = hashlib.sha256(raw.encode()).hexdigest()
            days = "; Max-Age=604800" if data.get("remember") is True else ""
            current = int(time.time())
            db.execute("DELETE FROM sessions WHERE expiry <= ?", (current,))
            db.execute("DELETE FROM sessions WHERE token = ?", (self.token(),))
            db.execute("INSERT INTO sessions (token, expiry, user_id) VALUES (?, ?, ?)",
                       (token, current + (604800 if days else 43200), user_id))
        self.json({"id": user_id, "username": username, "role": role, "setup": False}, headers={
            "Set-Cookie": self.session_cookie(raw, days),
        })

    def manage_users(self, method, user_id=None):
        if method == "GET" and user_id is None:
            with self.app.store.connection() as db:
                rows = db.execute("SELECT id, username, role, enabled FROM users ORDER BY id").fetchall()
            return self.json([dict(row) for row in rows])
        if method != "POST":
            raise HTTPError(404, "找不到该页面。")
        data = self.body(4096)
        role = field(data, "role", 10, True)
        if role not in ROLES:
            raise ValueError("请选择有效的角色。")
        with self.app.auth_lock, self.app.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            # Recheck the actor after taking the lock used for updates and logins.
            actor = db.execute("""SELECT 1 FROM sessions JOIN users ON users.id = sessions.user_id
                WHERE token = ? AND expiry > ? AND enabled = 1 AND role = 'admin'""",
                (self.token(), int(time.time()))).fetchone()
            if actor is None:
                raise HTTPError(403, "需要管理员权限。")
            if user_id is None:
                username = field(data, "username", 64, True)
                if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                    raise HTTPError(409, "该账号已存在。")
                db.execute("INSERT INTO users (username, salt, password, role) VALUES (?, ?, ?, ?)",
                           (username, *password_fields(read_password(data)), role))
            else:
                user = db.execute("SELECT role, enabled FROM users WHERE id = ?", (user_id,)).fetchone()
                if user is None:
                    raise HTTPError(404, "账号不存在。")
                enabled = data.get("enabled")
                if type(enabled) is not bool:
                    raise ValueError("请选择账号状态。")
                if user["role"] == "admin" and user["enabled"] and (role != "admin" or not enabled):
                    other = db.execute("SELECT 1 FROM users WHERE role = 'admin' AND enabled = 1 AND id != ?",
                                       (user_id,)).fetchone()
                    if other is None:
                        raise HTTPError(409, "至少保留一个启用的管理员账号。")
                db.execute("UPDATE users SET role = ?, enabled = ? WHERE id = ?", (role, enabled, user_id))
                reset = "password" in data
                if reset:
                    db.execute("UPDATE users SET salt = ?, password = ? WHERE id = ?",
                               (*password_fields(read_password(data)), user_id))
                if reset or role != user["role"] or enabled != bool(user["enabled"]):
                    db.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        return self.json({}, 201 if user_id is None else 200)

    def save_case(self, data):
        case_id = field(data, "id", 32)
        if data.get("kind", "case") != "case":
            raise ValueError("用例类型无效。")
        with self.app.library_lock:
            library = {case["id"]: case for case in self.app.store.library()}
            current = library.get(case_id)
            if case_id and (current is None or current["kind"] != "case"):
                raise HTTPError(404, "找不到要编辑的用例。")
            project_id = (current or {}).get("projectId") or field(data, "projectId", 32) or "huange"
            self.get_project(project_id)
            raw = data.get("steps")
            if not isinstance(raw, list) or not 1 <= len(raw) <= 100:
                raise ValueError("请添加 1 到 100 个步骤。")
            previous_references = {step["id"] for step in (current or {}).get("steps", []) if step["action"] == "flow"}
            steps = []
            for step in raw:
                if isinstance(step, dict) and step.get("action") == "flow":
                    flow = library.get(field(step, "id", 32))
                    if flow is None or flow["id"] not in previous_references:
                        raise ValueError("该步骤不是已保存的流程引用。")
                    steps.append({"action": "flow", "id": flow["id"]})
                else:
                    steps.append(device.validate_step(step))
            case = {"id": case_id or uuid4().hex, "kind": "case", "name": field(data, "name", 100, True),
                    "module": field(data, "module", 60) or "未分类", "version": field(data, "version", 40),
                    "description": field(data, "description", 350), "steps": steps, "engine": "adb",
                    "updated": now(), "projectId": project_id}
            self.app.store.save_case(case)
        return case

    def save_yaml_case(self, data):
        name = field(data, "name", 100, True)
        metadata = {"module": field(data, "module", 60) or "未分类", "version": field(data, "version", 40),
                    "description": field(data, "description", 350)}
        case_id = field(data, "id", 37)
        with self.app.library_lock:
            original = self.managed_case(case_id) if case_id else None
            project_id = field(data, "projectId", 32) or (original or {}).get("projectId", "huange")
            self.get_project(project_id)
            metadata["projectId"] = project_id
            origin_id = field(data, "originId", 40)
            if origin_id:
                origin = project_files.file_case(origin_id)
                if not origin or origin.get("engine") != "manual" or origin["projectId"] != project_id:
                    raise ValueError("请选择同一项目中已审核的手工用例。")
                metadata["origin"] = origin["origin"]
            elif original and original.get("origin"):
                if project_id != original["projectId"]:
                    raise ValueError("已关联需求的用例须保留原项目。")
                metadata["origin"] = original["origin"]
            if original and original["converted"]:
                metadata["conversionMode"] = original["conversionMode"]
            return project_files.write_yaml(name, data.get("yaml"), metadata, original)

    def managed_case(self, case_id):
        case = project_files.file_case(case_id)
        if not case or not case.get("managed"):
            raise HTTPError(404, "找不到可在网页编辑的用例文件。")
        self.get_project(case["projectId"])
        return case

    def yaml_file(self, case_id):
        case = next((item for item in project_files.yaml_cases() if item["id"] == case_id), None)
        if not case:
            raise HTTPError(404, "找不到项目 YAML 文件。")
        self.get_project(case["projectId"])
        target = project_files.project_path(case["source"])
        raw = target.read_bytes()
        return case, target, raw, hashlib.sha256(raw).hexdigest()

    def save_yaml_file(self, case_id, data):
        source = data.get("yaml")
        with self.app.library_lock:
            case, target, raw, revision = self.yaml_file(case_id)
            if data.get("revision") != revision:
                raise HTTPError(409, "文件已在其他地方修改，请重新打开后再保存。")
            archived = case["converted"] and project_files.is_archive_conversion(case["origin"])
            if archived:
                if not isinstance(source, str) or not 0 < len(source.encode("utf-8")) <= project_files.ARCHIVE_YAML_BYTES:
                    raise ValueError("请填写 16 MB 以内的 YAML 文件。")
            elif not isinstance(source, str) or not 0 < len(source) <= 60_000:
                raise ValueError("请填写 60,000 字以内的 YAML 文件。")
            content = project_files.read_yaml(source)
            info, steps = content.get("testinfo"), content.get("testcase")
            if not isinstance(info, list) or not info or not isinstance(info[0], dict):
                raise ValueError("testinfo 须包含用例信息。")
            limit = project_files.ARCHIVE_YAML_STEPS if archived else 200
            if not isinstance(steps, list) or not 1 <= len(steps) <= limit or not all(
                    isinstance(step, dict) and isinstance(step.get("operate_type"), str) for step in steps):
                raise ValueError(f"testcase 须包含 1 到 {limit} 个带 operate_type 的步骤。")
            if not case["converted"]:
                project_files.validate_yaml_steps(steps)
            restored = project_files.restore_yaml_association(source, content, raw.decode("utf-8-sig"))
            if restored != source:
                if archived and len(restored.encode("utf-8")) > project_files.ARCHIVE_YAML_BYTES:
                    raise ValueError("恢复用例关联后的 YAML 文件超过 16 MB。")
                if not archived and len(restored) > 60_000:
                    raise ValueError("恢复用例关联后的 YAML 文件超过 60,000 字。")
                source = restored
            saved = project_files.write_yaml_source(target, source)
            return {"file": saved, "yaml": source, "revision": hashlib.sha256(target.read_bytes()).hexdigest()}

    def list_conversions(self, project_id, *, files_only=False):
        self.get_project(project_id)
        with self.app.library_lock:
            archives = []
            for archive in ([] if files_only else project_files.list_archives(project_id)):
                try:
                    source = self.app.conversion_source(project_id, archive["id"])
                except (HTTPError, OSError, ValueError, KeyError, TypeError):
                    continue
                if source["cases"]:
                    archives.append(source)
            files = [item for item in project_files.yaml_cases()
                     if item["projectId"] == project_id and project_files.is_archive_conversion(item.get("origin"))]
            files.sort(key=case_conversion.conversion_choice, reverse=True)
            by_archive = {}
            for item in files:
                by_archive.setdefault(item["origin"].get("archiveId") or item["id"], item)
        return {"archives": archives, "yaml": list(by_archive.values())}

    def convert_archive(self, project_id, archive_id, data):
        station = self.station(required=True)
        station_id = station.id if station else None
        device_lock = station.device_lock if station else self.app.engine.device_lock
        serial = field(data, "serial", 150, True)
        profile = self.execution_profile(project_id)
        if not profile.get("appPackage") or not profile.get("appActivity"):
            raise ValueError("请先在「设备与帮助」为项目配置 App 包名和启动 Activity。")
        with self.app.library_lock:
            source = self.app.conversion_source(project_id, archive_id)
            if data.get("revision") != source["revision"]:
                raise HTTPError(409, "归档已更新，请核对最新用例后重新转换。")
            if not source["cases"]:
                raise ValueError("这份手工用例没有可转换的用例。")
        app = self.app
        if not app.codex.status()["ready"]:
            raise ValueError("Codex 模型未配置或不可用，请在「资源与支持」配置并测试连接。")
        with app.project_navigation_lock, app.conversion_lock:
            self.get_project(project_id)
            current = app.conversion_jobs.get(station_id)
            if current and current.snapshot()["status"] == "running":
                if current.serial == serial and current.source == source:
                    return current.snapshot()
                raise HTTPError(409, "已有真机转换在进行，请先处理当前任务。")
            if any(job.snapshot()["status"] == "running" and job.source["id"] == archive_id
                   and job.source["origin"]["projectId"] == project_id for job in app.conversion_jobs.values()):
                raise HTTPError(409, "这份用例正在另一台电脑上采集，请等待当前转换完成。")
            if app.store.active_device_run(serial, station_id) or not device_lock.acquire(blocking=False):
                raise HTTPError(409, "测试批次或页面读取正在使用设备，请稍后重试。")
            job = case_conversion.ConversionJob(source, serial)
            worker = threading.Thread(target=app.run_conversion, args=(job, profile, station, device_lock), daemon=True)
            try:
                worker.start()
            except RuntimeError:
                device_lock.release()
                raise
            app.conversion_jobs[station_id] = job
            return job.snapshot()

    def conversion_command(self, job_id, data):
        job = self.conversion_job()
        if not job or job.id != job_id:
            raise HTTPError(404, "找不到转换任务。")
        if data.get("command") != "cancel":
            raise ValueError("转换操作无效。")
        if not job.cancel():
            message = "正在写入 YAML，当前转换已进入保存阶段。" if job.snapshot().get("saving") else "当前转换已经结束。"
            raise HTTPError(409, message)
        return job.snapshot()

    def conversion_job(self):
        station = self.station()
        if station:
            return self.app.conversion_jobs.get(station.id)
        if self.uses_host_devices:
            return self.app.conversion_jobs.get(None)
        return None

    def codex_settings(self, method, path):
        codex = self.app.codex
        if method == "GET":
            return self.json(codex.status())
        if method == "DELETE":
            with self.app.codex_settings_lock:
                return self.json(codex.clear())
        data = self.body(20000)
        token = field(data, "token", 16384)
        kind = field(data, "kind", 10, True)
        model = field(data, "model", 100)
        base_url = field(data, "baseUrl", 1000) if "baseUrl" in data else None
        if path.endswith("/test"):
            return self.json(codex.test(codex.profile(token, kind, model, base_url)))
        with self.app.codex_settings_lock:
            return self.json(codex.save(codex.profile(token, kind, model, base_url)))

    def delete_case(self, case_id):
        with self.app.library_lock:
            store = self.app.store
            builtin = next((case for case in self.app.engine.builtin_cases() if case["id"] == case_id), None)
            case = builtin or next((item for item in store.library() if item["id"] == case_id and item["kind"] == "case"), None)
            if case is None:
                raise HTTPError(404, "用例不存在。")
            if store.active_case_run(case_id):
                raise HTTPError(409, "该用例正在排队或执行，请在批次结束后删除。")
            if builtin:
                store.delete_builtin_case(case_id)
            else:
                store.delete_case(case_id)
            store.delete_archive_item("execution", case.get("projectId") or "huange", case_id)

    def delete_file_case(self, case_id):
        with self.app.library_lock:
            case = next((item for item in project_files.yaml_cases() if item["id"] == case_id), None)
            if not case:
                case = next((item for item in project_files.pytest_cases() if item["id"] == case_id), None)
            if not case:
                raise HTTPError(404, "找不到项目中的用例文件。")
            if self.app.store.active_case_run(case_id, case["source"]):
                raise HTTPError(409, "该文件正在批次中排队或执行，请在批次结束后删除。")
            target = project_files.project_path(case["source"])
            resolved = target.resolve()
            project_root = project_files.PROJECT.resolve()
            folder = "testcase" if case["engine"] == "pytest" else "data"
            if not resolved.is_relative_to(project_root / folder) or resolved != project_root / case["source"]:
                raise HTTPError(409, "该文件的保存位置已更改，请刷新文件列表。")
            try:
                if case["engine"] == "pytest":
                    project_files.delete_pytest_case(target, case["target"].split("::", 1)[1])
                else:
                    target.unlink()
            except FileNotFoundError as error:
                raise HTTPError(404, "该用例文件已不存在。") from error
            except PermissionError as error:
                raise HTTPError(409, "无法更新用例文件，请检查文件是否被占用。") from error
            except (SyntaxError, ValueError) as error:
                raise HTTPError(409, "Pytest 文件内容已更改，请刷新文件列表。") from error
            self.app.store.delete_archive_item("execution", case.get("projectId") or "huange", case_id)
            with self.app.conversion_lock:
                for station_id, job in list(self.app.conversion_jobs.items()):
                    if (job.snapshot().get("file") or {}).get("id") == case_id:
                        del self.app.conversion_jobs[station_id]

    def get_project(self, project_id, *, include_deleted=False):
        project = self.app.store.get_project(project_id, include_deleted=include_deleted)
        if project is None:
            raise HTTPError(404, "项目不存在。")
        return project

    def public_project(self, project):
        saved = self.app.store.navigation_file(project["id"])
        return requirement_cases.public_project(project, saved["filename"] if saved else None)

    def project_knowledge(self, project_id, method, document_id=None):
        if method == "GET":
            self.get_project(project_id)
            return self.json({"documents": self.app.store.project_knowledge(project_id)})
        if method == "DELETE":
            with self.app.project_navigation_lock:
                self.get_project(project_id)
                if not self.app.store.delete_project_knowledge(project_id, document_id):
                    raise HTTPError(404, "需求资料不存在。")
            return self.json({"deleted": document_id})

        data = self.body(project_knowledge.MAX_BODY_BYTES)
        document_id = data.get("id")
        if document_id is not None and (not isinstance(document_id, str) or not re.fullmatch(ID, document_id)):
            raise ValueError("需求资料编号格式不正确。")
        title = field(data, "title", project_knowledge.MAX_TITLE, True)
        if re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", title):
            raise ValueError("需求资料标题须为单行文本。")
        content = project_knowledge.read_content(data.get("content", ""))
        with self.app.project_navigation_lock:
            self.get_project(project_id)
            document = self.app.store.save_project_knowledge(
                project_id, document_id or uuid4().hex, title, content, update=document_id is not None)
            if document is None:
                raise HTTPError(404, "需求资料不存在。")
        return self.json({"document": document}, 200 if document_id else 201)

    def import_project_knowledge(self, project_id):
        self.connection.settimeout(60)
        self.get_project(project_id)
        data = self.body(project_knowledge.MAX_REQUEST_BYTES)
        attachments = project_knowledge.read_attachments(data.get("files"))
        document_id = field(data, "id", 32)
        expected = None
        if document_id:
            if not re.fullmatch(ID, document_id):
                raise ValueError("需求资料编号格式不正确。")
            expected = next((item for item in self.app.store.project_knowledge(project_id)
                             if item["id"] == document_id), None)
            if expected is None:
                raise HTTPError(404, "需求资料不存在。")
            if data.get("updatedAt") != expected["updatedAt"]:
                raise HTTPError(409, "原需求已被修改，请重新打开后再试。")

        title = field(data, "title", project_knowledge.MAX_TITLE)
        if re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", title):
            raise ValueError("需求资料标题须为单行文本。")
        content = project_knowledge.read_content(data.get("content", ""), required=False)
        if document_id and content.strip():
            raise ValueError("重新整理时请使用附件来源。")
        name, summary = project_knowledge.curate_attachments(attachments, self.app.codex, supplement=content)
        with self.app.project_navigation_lock:
            self.get_project(project_id)
            saved = self.app.store.save_project_knowledge(project_id, document_id or uuid4().hex, title or name,
                                                          summary, update=bool(document_id), expected=expected)
        if saved is None:
            raise HTTPError(404, "需求资料不存在。")
        return self.json({"document": saved}, 200 if document_id else 201)

    def project_navigation(self, project_id, method, download):
        project = self.get_project(project_id)
        if method == "POST":
            data = self.body(requirement_cases.MAX_NAVIGATION * 6 + 4096)
            filename = field(data, "filename", 180, True)
            if not re.fullmatch(r'[^/\\:\x00-\x1f]+\.(?:md|txt)', filename, re.I):
                raise ValueError("请上传 Markdown 或 TXT 功能导航文件。")
            content = data.get("content")
            if not isinstance(content, str):
                raise ValueError("功能导航文件格式有误。")
            content = content.removeprefix("\ufeff")
            if not content.strip() or len(content) > requirement_cases.MAX_NAVIGATION or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", content):
                raise ValueError(f"功能导航须为非空文本，最多 {requirement_cases.MAX_NAVIGATION} 个字符。")
            with self.app.project_navigation_lock:
                self.get_project(project_id)
                self.app.store.save_navigation_file(project_id, filename, content)
            return self.json({"filename": filename, "content": content})
        document = self.app.navigation_document(project)
        if download:
            if document is None:
                raise HTTPError(404, "该项目还没有功能导航文件。")
            filename = quote(document["filename"], safe="")
            return self.send(document["content"].encode("utf-8"), "text/plain; charset=utf-8",
                             headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}"})
        return self.json(document)

    def save_project(self, data):
        project_id = field(data, "id", 32)
        name = field(data, "name", 80, True)
        project = {"id": project_id or uuid4().hex, "name": name,
                   "prefix": requirement_cases.case_prefix(data.get("prefix", "")),
                   "navigation": field(data, "navigation", 30000)}
        try:
            if not self.app.store.save_project(project, update=bool(project_id)):
                raise HTTPError(404, "项目不存在。")
        except sqlite3.IntegrityError as error:
            raise HTTPError(409, "该项目名称已存在。") from error
        return self.public_project(project)

    def delete_project(self, project_id):
        with self.app.project_navigation_lock, self.app.conversion_lock:
            self.get_project(project_id)
            if any(job.source["origin"]["projectId"] == project_id and job.snapshot()["status"] == "running"
                   for job in self.app.conversion_jobs.values()):
                raise HTTPError(409, "项目正在进行智能转译，请完成后再删除。")
            if not self.app.store.delete_project(project_id):
                raise HTTPError(404, "项目不存在。")
        return {"id": project_id}

    def project_library(self, *, include_managed_drafts=False):
        projects = {project["id"] for project in self.app.store.projects()}
        return [case for case in self.app.engine.list_library(include_managed_drafts=include_managed_drafts)
                if case["engine"] == "health" or (case.get("projectId") or "huange") in projects]

    def execution_profile(self, project_id, *, host=False):
        project = self.get_project(project_id) if project_id else None
        default = device.settings()
        if project_id != "huange":
            default = {**default, "appPackage": "", "appActivity": ""}
        profile = {**default, "serial": "", "environment": "", **self.app.store.execution_profile(project_id),
                   "projectId": project_id, "projectName": project["name"] if project else ""}
        if not host and not self.uses_host_devices:
            station = self.station()
            local = self.app.store.station_defaults(station.user_id, station.computer, project_id) if station and station.computer else {}
            profile.update(ip="127.0.0.1", serial=local.get("serial", ""), port=local.get("port", "4723"))
        return profile

    def save_execution_profile(self, project_id, data):
        self.get_project(project_id)
        profile = {key: field(data, key, limit) for key, limit in (
            ("appPackage", 200), ("appActivity", 200), ("serial", 150),
            ("environment", 100), ("port", 5))}
        package = profile["appPackage"]
        activity = profile["appActivity"]
        if not re.fullmatch(r"[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+", package) or not re.fullmatch(r"\.?[A-Za-z_$][\w.$]*", activity):
            raise ValueError("请输入有效的 Android 包名和启动 Activity。")
        if not profile["port"].isascii() or not profile["port"].isdigit() or not 1 <= int(profile["port"]) <= 65535:
            raise ValueError("Appium 端口须为 1 到 65535 的数字。")
        if profile["serial"] and not re.fullmatch(r"[a-zA-Z0-9_.:\-]+", profile["serial"]):
            raise ValueError("设备序列号格式不正确。")
        profile["ip"] = "127.0.0.1"
        if not self.uses_host_devices:
            current = self.app.store.execution_profile(project_id)
            defaults = device.settings()
            profile.update(serial=current.get("serial", ""), port=current.get("port", defaults["port"]))
        with self.app.project_navigation_lock:
            self.get_project(project_id)
            self.app.store.save_execution_profile(project_id, profile)
        return self.execution_profile(project_id)

    def delete_requirement_archive(self, project_id, batch_id):
        self.get_project(project_id)
        with self.app.library_lock:
            if not project_files.delete_archive(project_id, batch_id):
                raise HTTPError(404, "生成结果不存在。")
            store = self.app.store
            store.delete_archive_item("manual", project_id, batch_id)
            job = store.get_requirement_generation(project_id)
            if job and (job["result"] or {}).get("archive", {}).get("id") == batch_id:
                store.delete_requirement_generation(project_id, job["id"])

    def rename_requirement_archive(self, project_id, batch_id, data):
        title = requirement_cases.string(data.get("title"), 70, "文件名")
        if (re.search(r'[<>:"/\\|?*\x00-\x1f]', title) or title.endswith(".")
                or re.fullmatch(r"CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]", title.split(".", 1)[0].rstrip(), re.I)):
            raise ValueError("请输入可用于 Windows 下载的文件名。")
        with self.app.library_lock:
            target, original, _ = self.app.review_batch(project_id, batch_id)
            if original.get("title") != title:
                project_files.write_review(target.with_name("test-cases.json"), {**original, "title": title})
            return project_files.archive_entry(project_id, batch_id, title=title)

    def archive_organizer(self, method, area, project_id, kind, item_id):
        self.get_project(project_id)
        store = self.app.store
        if method == "GET" and kind == "document":
            document = store.archive_document(area, project_id, item_id)
            if document is None:
                raise HTTPError(404, "文档不存在。")
            filename = quote(document["name"], safe="")
            return self.send(document["content"], "application/octet-stream",
                             headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}"})
        if method == "DELETE" and kind:
            if kind == "folder":
                deleted = store.delete_archive_folder(area, project_id, item_id)
            else:
                deleted = store.delete_archive_item(area, project_id, item_id, document=True)
            if not deleted:
                raise HTTPError(404, "归档项目不存在。")
            return self.json({})
        if method == "GET" and not kind:
            return self.json(store.archive_organization(area, project_id))
        if method != "POST" or kind:
            raise HTTPError(404, "找不到该页面。")

        data = self.body(ARCHIVE_DOCUMENT_LIMIT * 4 // 3 + 4096)
        action = data.get("action")
        if action == "folder":
            name = field(data, "name", 80, True)
            if name in (".", "..") or re.search(r'[\x00-\x1f<>:"/\\|?*]', name):
                raise ValueError("文件夹名称包含不支持的字符。")
            folder = uuid4().hex
            try:
                store.create_archive_folder(area, project_id, folder, name)
            except sqlite3.IntegrityError as error:
                raise HTTPError(409, "已有同名文件夹。") from error
            return self.json({"id": folder}, 201)

        folder = field(data, "folder", 32)
        if folder and not re.fullmatch(ID, folder):
            raise ValueError("文件夹格式不正确。")
        with self.app.library_lock:
            if action == "upload":
                name = field(data, "name", 180, True)
                if name in (".", "..") or re.search(r'[\x00-\x1f<>:"/\\|?*]', name):
                    raise ValueError("文件名称包含不支持的字符。")
                try:
                    content = base64.b64decode(field(data, "content", ARCHIVE_DOCUMENT_LIMIT * 4 // 3, True), validate=True)
                except (ValueError, binascii.Error) as error:
                    raise ValueError("文档格式不正确，文件大小上限为 12 MB。") from error
                if not content or len(content) > ARCHIVE_DOCUMENT_LIMIT:
                    raise ValueError("请选择大小在 12 MB 以内的非空文档。")
                item = uuid4().hex
                saved = store.save_archive_item(area, project_id, item, folder, name=name, content=content)
            elif action == "move":
                item = field(data, "id", 64, True)
                if data.get("document") is True:
                    exists = bool(store.archive_document(area, project_id, item))
                elif area == "manual":
                    exists = any(entry["id"] == item for entry in project_files.list_archives(project_id))
                else:
                    exists = any(entry["id"] == item and entry["engine"] != "manual"
                                 and (entry.get("projectId") or "huange") == project_id
                                 for entry in self.app.engine.list_library(include_managed_drafts=True))
                if not exists:
                    raise HTTPError(404, "要移动的文件或用例不存在。")
                saved = store.save_archive_item(area, project_id, item, folder)
            else:
                raise ValueError("请选择归档操作。")
        if not saved:
            raise HTTPError(404, "目标文件夹不存在。")
        return self.json({"id": item}, 201 if action == "upload" else 200)

    def save_requirement_cases(self, project_id, batch_id, data, *, approve):
        with self.app.library_lock:
            target, original, current = self.app.requirement_preview(project_id, batch_id)
            if (data.get("baseVersion", "") != current.get("version", "")
                    or data.get("editVersion", "") != current.get("editVersion", "")):
                raise HTTPError(409, "其他页面已保存此批次，请刷新后再编辑。")
            prefix = original["cases"][0]["id"].rsplit("-", 1)[0]
            cases, questions = requirement_cases.validate_result(
                {"cases": data.get("cases"), "questions": original["questions"]}, prefix, editing=True,
                design=original.get("design", "chained"),
            )
            if not cases or len(cases) != len(original["cases"]):
                raise ValueError("请提交完整的用例批次。")
            coverage = {}
            for case in cases:
                coverage[case["coverage"]] = coverage.get(case["coverage"], 0) + 1
            document = {**original, "cases": cases, "questions": questions, "coverage": coverage}
            if approve:
                version = str(int(current.get("version") or "0") + 1)
                document.update(version=version, reviewedAt=now(), reviewedBy=self.identity["username"])
                project_files.write_review(target.with_name(f"review-{version}.json"), document)
                project_files.write_review(target, document)
            else:
                document.update(version=current.get("version", ""), editVersion=uuid4().hex)
                project_files.write_review(target.with_name("preview.json"), document)
        return document

    @staticmethod
    def batch_case(case, library, project_id):
        if case is None or case["kind"] != "case":
            raise ValueError("选中的用例已不存在。")
        if case["engine"] == "manual":
            raise ValueError("手工用例需要先关联可执行的 YAML。")
        if case["engine"] != "health" and (case.get("projectId") or "huange") != project_id:
            raise ValueError("同一批次请选择同一项目的自动化用例。")
        steps = []
        for step in case["steps"]:
            if step["action"] == "flow":
                flow = library.get(step["id"])
                if not flow:
                    raise ValueError(f"「{case['name']}」引用的前置流程已不存在。")
                steps.extend(flow["steps"])
            else:
                steps.append(step)
        if len(steps) > 200:
            raise ValueError(f"「{case['name']}」展开后超过 200 个步骤。")
        return {**case, "steps": steps}

    def enqueue(self, data):
        ids = data.get("ids")
        if not isinstance(ids, list) or not 1 <= len(ids) <= 50 or not all(isinstance(item, str) for item in ids):
            raise ValueError("请选择 1 到 50 条用例。")
        library = {case["id"]: case for case in self.project_library()}
        destination = field(data, "executionTarget", 20) or "paired"
        if destination not in ("paired", "virtual"):
            raise ValueError("请选择有效的执行位置。")
        virtual = destination == "virtual"
        profile = self.execution_profile(field(data, "projectId", 32) or "huange", host=virtual)
        cases = [self.batch_case(library.get(case_id), library, profile["projectId"])
                 for case_id in dict.fromkeys(ids)]
        serial = field(data, "serial", 150)
        if virtual:
            self.validate_virtual_device(serial)
        station = None if virtual else self.station(required=True)
        return self.app.engine.queue(field(data, "name", 100, True), field(data, "version", 40),
                                     cases, serial or profile["serial"], profile, station=station,
                                     reruns=data.get("reruns"), virtual_owner=self.identity["id"] if virtual else None)

    @staticmethod
    def virtual_devices():
        return [item for item in device.devices() if item["status"] == "device"
                and re.fullmatch(r"emulator-[0-9]+", item["serial"])]

    def validate_virtual_device(self, serial):
        if not any(item["serial"] == serial for item in self.virtual_devices()):
            raise HTTPError(409, "请选择后台主机上在线的 Android 模拟器。")

    def list_runs(self, query):
        status = query.get("status", [""])[0]
        keyword = query.get("q", [""])[0].casefold()
        runs = []
        for run in self.app.store.runs():
            if run["status"] in ("passed", "partial", "skipped") and any(
                case["engine"] in ("pytest", "yaml") for case in run["cases"]
            ):
                folder = self.app.engine.folder(run["id"], archived=True)
                if not (folder / "summary.json").is_file():
                    run = corrected_run(run, load_results(run, folder))
            runs.append(run)
        matches = [run for run in runs if (not status or run["status"] == status)
                   and (not keyword or keyword in (run["name"] + " " + run["version"] + " " + run["serial"]).casefold())]
        return runs, matches

    def run_detail(self, run_id, action):
        run = self.app.store.get_run(run_id)
        if run is None:
            raise HTTPError(404, "执行批次不存在。")
        folder = self.app.engine.folder(run_id, archived=True)
        if action == "report":
            entries = load_results(run, folder)
            corrected = corrected_run(run, entries)
            report_path = folder / "report.xml"
            has_stopped_case = any(entry["status"] == "stopped" for entry in entries)
            if corrected is run and not (has_stopped_case and report_path.is_file()):
                self.file(report_path, "application/xml; charset=utf-8", "attachment; filename=batch-report.xml")
            else:
                report = Engine.report_xml(corrected, entries, summarize(corrected, entries))
                self.send(report, "application/xml; charset=utf-8",
                          headers={"Content-Disposition": "attachment; filename=batch-report.xml"})
        elif action == "summary":
            if not (folder / "results.json").is_file():
                raise HTTPError(404, "文件尚未生成。")
            entries = load_results(run, folder)
            payload = {"summary": report_summary(corrected_run(run, entries), entries), "results": entries,
                       "executionProfile": run.get("executionProfile"), "appVersion": run.get("appVersion"),
                       "parentRunId": run.get("parentRunId"), "caseVersions": case_versions(run)}
            self.json(payload, headers={"Content-Disposition": "attachment; filename=batch-summary.json"})
        elif action == "log":
            self.file(folder / "execution.log", "text/plain; charset=utf-8", "attachment; filename=execution.log")
        elif action == "log-preview":
            tail = ""
            try:
                with (folder / "execution.log").open("rb") as stream:
                    stream.seek(max(0, os.fstat(stream.fileno()).st_size - 50000))
                    tail = stream.read().decode("utf-8", "replace")
            except FileNotFoundError:
                pass
            self.json({"name": run["name"], "log": mask_input(tail), "hasLog": (folder / "execution.log").is_file()})
        elif action and re.fullmatch(RUN_SCREENSHOT, action):
            self.file(folder / action, "image/png")
        elif action:
            raise HTTPError(404, "找不到资源。")
        else:
            log = folder / "execution.log"
            results = folder / "results.json"
            entries = load_results(run, folder)
            run = corrected_run(run, entries)
            progress = run.get("progress")
            if run["status"] == "running" and progress and not progress.get("step"):
                try:
                    step = json.loads((folder / f"progress-{progress['caseIndex']}.json").read_text(encoding="utf-8"))
                    progress = {**progress, "step": step}
                except (OSError, ValueError):
                    pass
            self.json({**safe_batch(run), "progress": progress, "results": entries, "summary": report_summary(run, entries),
                       "canControl": self.can_control_run(run),
                       "canRetryFailed": not run["status"] in ("queued", "running") and any(entry["status"] == "failed" for entry in entries),
                       "hasLog": log.is_file(), "hasReport": (folder / "report.xml").is_file(),
                       "hasSummary": results.is_file(),
                       "artifactPath": str(folder) if folder.is_dir() else ""})

    def delete_run(self, run_id):
        with self.app.run_files_lock, self.app.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT status FROM runs WHERE id = ?", (run_id,)).fetchone()
            if row is None:
                raise HTTPError(404, "执行批次不存在。")
            if row["status"] in ("queued", "running"):
                raise HTTPError(409, "请先结束或取消该批次。")
            try:
                self.app.engine.delete_artifacts(run_id)
            except OSError as error:
                raise HTTPError(409, "批次文件暂时无法删除，请关闭正在使用这些文件的程序后重试。") from error
            db.execute("DELETE FROM runs WHERE id = ?", (run_id,))
        self.json({})

    def inspect_phone(self, data):
        serial = field(data, "serial", 150, True)
        if re.fullmatch(r"emulator-[0-9]+", serial):
            raise ValueError("请选择一台已连接的 Android 手机。")
        tap = None
        if "tap" in data:
            point = data["tap"]
            if not isinstance(point, dict):
                raise ValueError("点击位置格式有误。")
            tap = device.validate_step({"action": "tap", "x": point.get("x"), "y": point.get("y")})
        engine = self.app.engine
        station = self.station(required=True)
        lock = station.device_lock if station else engine.device_lock
        if not lock.acquire(blocking=False):
            raise HTTPError(409, "自动化批次正在使用设备，请在批次结束后重试。")
        try:
            if self.app.store.active_device_run(serial, station.id if station else None):
                raise HTTPError(409, "该手机有执行中或排队中的批次。")
            with device.use_station(station):
                device.select_device(serial)
                if tap is not None:
                    device.perform(serial, tap)
                    time.sleep(.4)
                return device.capture_page(serial)
        finally:
            lock.release()

    def run_overview(self, run):
        folder = self.app.engine.folder(run["id"], archived=True)
        return {**run, "summary": report_summary(run, load_results(run, folder)),
                "hasLog": (folder / "execution.log").is_file()}

    def file(self, path, content_type, download=None):
        if not path.is_file():
            raise HTTPError(404, "文件尚未生成。")
        try:
            content = path.read_bytes()
        except FileNotFoundError as error:
            raise HTTPError(404, "文件尚未生成。") from error
        self.send(content, content_type, headers={"Content-Disposition": download} if download else None)

    def dispatch(self, method):
        if not self.server.accepting:
            raise HTTPError(403, "局域网访问已关闭。")
        host = self.headers.get("Host")
        if host not in self.server.hosts:
            raise HTTPError(403, "请从启动时显示的工作台地址访问。")
        if method != "GET" and self.headers.get("Origin") not in (None, f"{self.server.scheme}://{host}"):
            raise HTTPError(403, "请求来源无效。")
        parsed = urlsplit(self.path)
        path, query = parsed.path, parse_qs(parsed.query)
        if method == "GET" and path in STATIC:
            name, content_type = STATIC[path]
            return self.file(device.ROOT / "static" / name, content_type)
        if method == "GET" and path == "/api/session":
            return self.json(self.account())
        if method == "POST" and path == "/api/device-agent/poll":
            return self.poll_device_agent()
        if method == "POST" and path in ("/api/setup", "/api/login"):
            if path == "/api/setup" and self.client_address[0] != self.server.bind_ip:
                raise HTTPError(403, "请在工作台所在的电脑上创建初始管理员账号。")
            return self.authenticate(self.body(), path == "/api/setup")
        self.identity = self.account()
        if not self.identity["username"]:
            raise HTTPError(401, "请先登录工作台。")
        role = self.identity["role"]
        if not allowed(role, method, path):
            raise HTTPError(403, "当前账号没有此操作的权限。")
        if path == "/api/lan":
            return self.lan_settings(method)
        if path == "/api/device-connection":
            return self.device_connection(method)
        if method == "GET" and path == "/api/device-connection/download":
            filename = f"app-lab-device-connector-{CONNECTOR_VERSION}.zip"
            return self.send(self.app.connector_package(), "application/zip",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})
        if path == "/api/users":
            return self.manage_users(method)
        if method == "POST" and path == REQUIREMENT_REVIEW_PDF:
            return self.import_requirement_review_pdf()
        pdf_match = re.fullmatch(PROJECT_REVIEW_PDF, path) if method == "POST" else None
        materials_match = re.fullmatch(PROJECT_REVIEW_MATERIALS, path) if method == "POST" else None
        match = pdf_match or materials_match or re.fullmatch(REQUIREMENT_REVIEWS, path)
        if match and method in ("GET", "POST"):
            project = self.get_project(match[1])
            user_id = self.identity["id"]
            if method == "GET":
                return self.json(self.app.store.get_requirement_review(user_id, project["id"]))
            if pdf_match:
                source = self.read_requirement_review_pdf()
            elif materials_match:
                self.connection.settimeout(30)
                source = requirement_review.read_materials(self.body(requirement_review.MAX_REQUEST_BYTES))
            else:
                source = requirement_cases.string(self.body(128 * 1024).get("source"),
                                                  requirement_review.MAX_SOURCE, "需求正文")
            if not self.app.codex.status()["ready"]:
                raise HTTPError(409, "请先在「资源与支持」配置并测试 Codex 模型连接。")
            with self.app.project_navigation_lock:
                self.get_project(project["id"])
                return self.json(self.app.start_requirement_review(user_id, project, source), 202)
        if (user_route := re.fullmatch(r"/api/users/([1-9][0-9]{0,17})", path)):
            return self.manage_users(method, int(user_route[1]))
        if method == "GET" and path == "/api/requirements/options":
            projects = self.app.store.projects()
            return self.json({"providers": requirement_cases.providers(),
                              "projects": [self.public_project(project) for project in projects]})
        if method == "DELETE" and (match := re.fullmatch(fr"/api/projects/({PROJECT_ID})", path)):
            return self.json(self.delete_project(match[1]))
        if method == "POST" and (match := re.fullmatch(fr"/api/projects/({PROJECT_ID})/knowledge/import", path)):
            return self.import_project_knowledge(match[1])
        match = re.fullmatch(fr"/api/projects/({PROJECT_ID})/knowledge(?:/({ID}))?", path)
        if match and ((method in ("GET", "POST") and not match[2]) or (method == "DELETE" and match[2])):
            return self.project_knowledge(match[1], method, match[2])
        match = re.fullmatch(fr"/api/projects/(huange|{ID})/navigation", path)
        if match and method in ("GET", "POST"):
            return self.project_navigation(match[1], method, "download" in query)
        match = re.fullmatch(fr"/api/projects/(huange|{ID})/execution", path)
        if match and method == "GET":
            return self.json(self.execution_profile(match[1]))
        if match and method == "POST":
            return self.json(self.save_execution_profile(match[1], self.body()))
        match = re.fullmatch(fr"/api/requirements/(review|preview)/(huange|{ID})/({project_files.ARCHIVE_ID})", path)
        if match and method == "GET":
            with self.app.library_lock:
                document = self.app.requirement_preview(match[2], match[3])[2]
            return self.json(document)
        if match and method == "POST":
            return self.json(self.save_requirement_cases(match[2], match[3], self.body(2 * 1024 * 1024),
                                                         approve=match[1] == "review"))
        if method == "GET" and path == "/api/requirements/codex":
            status = self.app.codex.status()
            if role != "admin":
                return self.json({"ready": status["ready"],
                                  "message": "Codex 已就绪。" if status["ready"] else "请联系管理员配置 Codex。"})
            return self.json(status)
        if path == "/api/codex" or (method == "POST" and path == "/api/codex/test"):
            return self.codex_settings(method, path)
        if method == "POST" and path == "/api/requirements/projects":
            return self.json(self.save_project(self.body()), 201)
        if method == "GET" and path == "/api/requirements/huange-navigation":
            return self.file(requirement_cases.NAVIGATION, "text/plain; charset=utf-8")
        if method == "GET" and path == "/api/requirements/template":
            design = query.get("design", ["chained"])[0]
            workbook = requirement_cases.default_template(design=design)
            return self.send(workbook, requirement_cases.XLSX_MIME,
                             headers={"Content-Disposition": f"attachment; filename={design}-cases-template.xlsx"})
        if method == "POST" and path == "/api/requirements/generate":
            self.connection.settimeout(60)
            data = self.body(requirement_cases.MAX_GENERATION_BODY)
            project = self.get_project(field(data, "projectId", 32) or requirement_cases.HUANGE["id"])
            document = self.app.navigation_document(project)
            if document:
                project = {**project, "navigation": document["content"]}
            with self.app.project_navigation_lock:
                self.get_project(project["id"])
                return self.json(self.app.start_requirement_generation(project, data), 202)
        match = re.fullmatch(fr"/api/requirements/generation/(huange|{ID})", path)
        if method == "GET" and match:
            self.get_project(match[1])
            with self.app.library_lock:
                job = self.app.store.get_requirement_generation(match[1])
                if job and job["result"] and (archive := job["result"].get("archive")):
                    try:
                        _, original, preview = self.app.requirement_preview(match[1], archive["id"])
                    except HTTPError as error:
                        if error.status != 404:
                            raise
                        job = None
                    else:
                        job["result"].update(preview)
                        job["result"]["archive"] = project_files.archive_entry(match[1], archive["id"], title=original.get("title") or "")
            return self.json(job)
        match = re.fullmatch(fr"{ARCHIVE_ORGANIZER}(?:/(folder|document)/({ID}))?", path)
        if match:
            return self.archive_organizer(method, *match.groups())
        if method == "POST" and (match := re.fullmatch(REQUIREMENT_ARCHIVE_TITLE, path)):
            return self.json(self.rename_requirement_archive(*match.groups(), self.body()))
        match = re.fullmatch(fr"/api/requirements/archives/(huange|{ID})(?:/({project_files.ARCHIVE_ID}))?", path)
        if match:
            if method == "DELETE" and match[2]:
                self.delete_requirement_archive(match[1], match[2])
                return self.json({})
            if method == "GET" and not match[2]:
                self.get_project(match[1])
                with self.app.library_lock:
                    archives = project_files.list_archives(match[1])
                return self.json(archives)
        match = re.fullmatch(fr"/api/requirements/files/(huange|{ID})/({project_files.ARCHIVE_ID})/test-cases\.(xlsx|json)", path)
        if method == "GET" and match:
            project_id, batch_id, extension = match.groups()
            self.get_project(project_id, include_deleted=True)
            archive = project_files.project_path(f"{project_files.MANUAL_DIR}/{project_id}/{batch_id}")
            filename = f"test-cases.{extension}"
            if not project_files.within(archive / filename, project_files.project_path(project_files.MANUAL_DIR)):
                raise HTTPError(404, "文件不存在。")
            mime = requirement_cases.XLSX_MIME if extension == "xlsx" else "application/json; charset=utf-8"
            disposition = f"attachment; filename={filename}"
            title = project_files.archive_entry(project_id, batch_id)["title"]
            if title:
                disposition += f"; filename*=UTF-8''{quote(f'{title}.{extension}', safe='')}"
            return self.file(archive / filename, mime, disposition)
        match = re.fullmatch(fr"/api/requirements/files/(huange|{ID})/({project_files.ARCHIVE_ID})/(review-[1-9][0-9]*\.json)", path)
        if method == "GET" and match:
            with self.app.library_lock:
                target, _, _ = self.app.review_batch(match[1], match[2], include_deleted=True)
            reviewed = target.with_name(match[3])
            if not project_files.within(reviewed, target.parent):
                raise HTTPError(404, "审核文件不存在。")
            return self.file(reviewed, "application/json; charset=utf-8", f"attachment; filename={match[3]}")
        if method == "POST" and path == "/api/logout":
            station = self.station()
            if station:
                station.close()
            with self.app.store.connection() as db:
                db.execute("DELETE FROM sessions WHERE token = ?", (self.token(),))
            return self.json({}, headers={"Set-Cookie": self.session_cookie("", "; Max-Age=0")})
        if method == "GET" and path == "/api/environment":
            requested = query.get("projectId", [""])[0]
            current = self.app.store.get_project(requested) if requested else None
            projects = self.app.store.projects() if current is None else []
            profile = self.execution_profile(current["id"] if current else (projects[0]["id"] if projects else ""))
            connector = {"connectorVersion": CONNECTOR_VERSION}
            if not self.uses_host_devices:
                station = self.station()
                if not station or not station.online:
                    return self.json({**connector, "devices": [], "profile": profile, "adbError": "请先连接这台电脑。",
                                      "connection": {"online": False, "local": False}})
                result = station.call("environment", profile=profile)
                return self.json({**result, **connector, "profile": profile,
                                  "connection": {"online": True, "local": False, "name": station.label}})
            result = self.app.get_environment("refresh" in query, profile)
            return self.json({**result, **connector, "connection": {"local": True, "online": True}})
        if method == "GET" and path == "/api/devices":
            with device.use_station(self.station(required=True)):
                return self.json(device.devices())
        if method == "GET" and path == "/api/devices/virtual":
            return self.json(self.virtual_devices())
        if method == "POST" and path == "/api/devices/current-page":
            return self.json(self.inspect_phone(self.body()))
        if method == "POST" and path == "/api/smart-cases/step":
            data = self.body(2 * project_files.ARCHIVE_YAML_BYTES + 4096)
            action = field(data, "action", 20, True)
            step = {}
            if action in ("click", "check", "send_keys"):
                kind = field(data, "locatorType", 20, True)
                if kind not in project_files.CHECK_LOCATORS:
                    raise ValueError("请选择有效的元素定位。")
                value = field(data, "locator", 3000, True)
                step.update(find_type=kind, element_info=value)
                if action == "send_keys":
                    text = data.get("text")
                    if not isinstance(text, str) or not 1 <= len(text) <= 3000:
                        raise ValueError("请输入 1 到 3,000 个字符。")
                    step["send_content"] = text
            elif action in ("sleep", "back"):
                times = data.get("times")
                if type(times) is not int or not 1 <= times <= 30:
                    raise ValueError("等待秒数或返回次数须为 1 到 30 的整数。")
                step["times"] = times
            else:
                raise ValueError("请选择受支持的 YAML 操作。")
            step.update(operate_type=action, path=field(data, "label", 200, True))
            return self.json({"yaml": project_files.append_yaml_step(data.get("yaml"), field(data, "name", 100), step)})
        if method == "GET" and path == "/api/appium/job":
            station = self.station(required=True)
            owner = station or self.app
            with self.app.appium_job_lock:
                job = owner.appium_job
                snapshot = job.copy() if job and query.get("id") == [job["id"]] else None
            return self.json(snapshot)
        if method == "POST" and path in ("/api/appium/start", "/api/appium/stop"):
            data = self.body()
            profile = self.execution_profile(field(data, "projectId", 32) or "huange")
            station = self.station(required=True)
            action = path.rsplit("/", 1)[-1]
            identifier = field(data, "jobId", 32)
            if not identifier:
                return self.json(self.app.change_appium(action, profile, station))
            if not re.fullmatch(ID, identifier):
                raise ValueError("无效的 Appium 操作编号。")
            owner = station or self.app
            with self.app.appium_job_lock:
                current = owner.appium_job
                if current and current["id"] == identifier:
                    snapshot = current.copy()
                else:
                    if current and current["status"] == "running":
                        raise HTTPError(409, "这台电脑正在处理 Appium 请求，请稍后重新检测。")
                    job = {"id": identifier, "action": action, "status": "running"}
                    worker = threading.Thread(target=self.app.run_appium_job, args=(job, profile, station), daemon=True)
                    worker.start()
                    owner.appium_job = job
                    snapshot = job.copy()
            return self.json(snapshot, 202)
        if path == "/api/library":
            if method == "GET":
                items = self.project_library(include_managed_drafts=role != "viewer" and "includeDrafts" in query)
                return self.json([item for item in items
                                  if item["kind"] == "case" and item["engine"] != "manual"])
            if method == "POST":
                data = self.body()
                save = self.save_yaml_case if data.get("format") == "yaml" else self.save_case
                return self.json(save(data), 201)
        if method == "GET" and path == "/api/yaml-files":
            projects = {project["id"] for project in self.app.store.projects()}
            return self.json([case for case in project_files.yaml_cases() if case["projectId"] in projects])
        match = re.fullmatch(fr"/api/yaml-files/({FILE_ID})", path)
        if match and method == "GET":
            case, _, raw, revision = self.yaml_file(match[1])
            return self.json({"file": case, "yaml": raw.decode("utf-8-sig"), "revision": revision})
        if match and method == "POST":
            return self.json(self.save_yaml_file(match[1], self.body(2 * project_files.ARCHIVE_YAML_BYTES + 4096)))
        if method == "GET" and path == "/api/conversions":
            return self.json(self.list_conversions(query.get("projectId", ["huange"])[0], files_only=query.get("filesOnly") == ["1"]))
        if method == "GET" and path == "/api/conversions/job":
            job = self.conversion_job()
            return self.json(job.snapshot() if job else None)
        match = re.fullmatch(fr"/api/conversions/job/({ID})", path)
        if match and method == "POST":
            return self.json(self.conversion_command(match[1], self.body()))
        match = re.fullmatch(fr"/api/conversions/(huange|{ID})/({project_files.ARCHIVE_ID})", path)
        if match and method == "GET":
            with self.app.library_lock:
                source = self.app.conversion_source(match[1], match[2])
            return self.json(source)
        if match and method == "POST":
            return self.json(self.convert_archive(match[1], match[2], self.body()), 202)
        match = re.fullmatch(fr"/api/library/({FILE_ID})", path)
        if match and method == "GET":
            case = self.managed_case(match[1])
            return self.json({"yaml": project_files.project_path(case["source"]).read_text(encoding="utf-8-sig")})
        if match and method == "DELETE":
            self.delete_file_case(match[1])
            return self.json({})
        match = re.fullmatch(fr"/api/library/({ID}|builtin-[a-z]+)", path)
        if match and method == "DELETE":
            self.delete_case(match[1])
            return self.json({})
        if path == "/api/runs":
            if method == "POST":
                data = self.body()
                with self.app.library_lock:
                    run = self.enqueue(data)
                return self.json(run, 201)
            if method == "GET":
                runs, matches = self.list_runs(query)
                page = max(1, int(query.get("page", ["1"])[0]))
                start = (page - 1) * 20
                return self.json({"runs": [
                    safe_batch(self.run_overview(run))
                    for run in matches[start:start + 20]],
                                  "total": len(matches), "stats": {key: sum(run["status"] == key for run in runs)
                                                                  for key in STATUS_LABELS}})
        if method == "GET" and path == "/api/runs/export":
            return self.send(csv_report(self.run_overview(run) for run in self.list_runs(query)[1]), "text/csv; charset=utf-8",
                             headers={"Content-Disposition": "attachment; filename=workbench-runs.csv"})
        match = re.fullmatch(f"/api/runs/({ID})(?:/([^/]+))?", path)
        if match:
            if method == "GET":
                with self.app.run_files_lock:
                    return self.run_detail(*match.groups())
            if method == "DELETE" and match[2] is None:
                return self.delete_run(match[1])
            if method == "POST" and match[2] == "cancel":
                run = self.app.store.get_run(match[1])
                if not run or not self.can_control_run(run):
                    raise HTTPError(403, "请在执行该批次的电脑上管理。")
                if not self.app.store.cancel(match[1]):
                    raise HTTPError(409, "该批次已开始或已经结束。")
                return self.json({})
            if method == "POST" and match[2] == "stop":
                run = self.app.store.get_run(match[1])
                if not run or not self.can_control_run(run):
                    raise HTTPError(403, "请在执行该批次的电脑上管理。")
                if not self.app.store.update_run(match[1], stopRequested=True):
                    raise HTTPError(409, "只有执行中的批次可以停止。")
                return self.json({})
            if method == "POST" and match[2] in ("retry", "retry-failed"):
                run = self.app.store.get_run(match[1])
                if not run:
                    raise HTTPError(404, "执行批次不存在。")
                if not self.can_control_run(run):
                    raise HTTPError(403, "请在执行该批次的电脑上管理。")
                if run["status"] in ("queued", "running"):
                    raise HTTPError(409, "请等待当前批次结束。")
                cases = run["cases"]
                if match[2] == "retry-failed":
                    folder = self.app.engine.folder(run["id"], archived=True)
                    entries = load_results(run, folder)
                    cases = [case for case, result in zip(cases, entries) if result["status"] == "failed"]
                    if not cases:
                        raise HTTPError(409, "该批次没有失败的自动化用例。")
                with self.app.library_lock:
                    library = {case["id"]: case for case in self.project_library()}
                    pytest_targets = {case["target"]: case for case in library.values() if case["engine"] == "pytest"}
                    profile = run.get("executionProfile")
                    project_id = (profile or {}).get("projectId") or "huange"
                    current_cases = []
                    for previous in cases:
                        current = library.get(previous["id"])
                        if current is None and previous["engine"] == "pytest":
                            current = pytest_targets.get(previous.get("target", "testcase/test_All.py::TestAll::test_case_001"))
                        if current is None:
                            raise HTTPError(409, "此批次包含已删除或当前无法执行的用例。")
                        current_cases.append(self.batch_case(current, library, project_id))
                    virtual_owner = run.get("virtualOwner")
                    if virtual_owner is not None:
                        self.validate_virtual_device(run["serial"])
                    station = None if virtual_owner is not None else self.station(required=True)
                    if station and profile:
                        current_profile = self.execution_profile(project_id)
                        profile = {**profile, "port": current_profile["port"], "ip": current_profile["ip"]}
                    retry = self.app.engine.queue(run["name"], run["version"], current_cases, run["serial"],
                                                  profile, parent=run["id"], station=station, reruns=run.get("reruns"),
                                                  virtual_owner=virtual_owner)
                return self.json(retry, 201)
        raise HTTPError(404, "找不到该页面。")

    def handle_request(self, method):
        self.connection.settimeout(15)
        try:
            self.dispatch(method)
        except HTTPError as error:
            self.json({"error": str(error)}, error.status)
        except (ValueError, device.DeviceError) as error:
            self.json({"error": str(error)}, 400)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            pass
        except Exception:
            traceback.print_exc()
            self.json({"error": "工作台出错，请查看启动窗口。"}, 500)

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")

    def do_PUT(self):
        self.handle_request("PUT")

    def do_DELETE(self):
        self.handle_request("DELETE")


def lock_runtime(file):
    if os.name == "nt":
        import msvcrt
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)


def main():
    parser = argparse.ArgumentParser(description="真机自动化测试工作台")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-dir", type=Path, default=device.ROOT / ".runtime")
    binding = parser.add_mutually_exclusive_group()
    binding.add_argument("--lan", type=lan_interface, metavar="IP/PREFIX", help="仅监听指定的局域网 IPv4 地址并允许同网段访问")
    binding.add_argument("--share-lan", metavar="IP", help="保留本机入口并在指定的本机网卡上打开局域网访问")
    parser.add_argument("--tls-cert", type=Path, metavar="PEM", help="HTTPS 证书文件，需与访问 IP 匹配")
    parser.add_argument("--tls-key", type=Path, metavar="PEM", help="HTTPS 证书的私钥文件")
    parser.add_argument("--open", action="store_true", help="启动后打开工作台网页")
    args = parser.parse_args()
    shared_interface = lan_interfaces().get(args.share_lan) if args.share_lan else None
    if args.share_lan and not shared_interface:
        parser.error("找不到指定的本机局域网网卡。")
    tls = None
    if args.tls_cert or args.tls_key:
        if not (args.tls_cert and args.tls_key):
            parser.error("--tls-cert 和 --tls-key 需一起填写。")
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        try:
            tls.load_cert_chain(args.tls_cert, args.tls_key)
        except OSError as error:
            parser.error(f"无法读取 HTTPS 证书或私钥。{error}")
    runtime = args.data_dir.resolve()
    runtime.mkdir(parents=True, exist_ok=True)
    with (runtime / "instance.lock").open("ab") as lock:
        try:
            lock_runtime(lock)
        except OSError:
            parser.exit(1, "该数据目录已有工作台在运行。\n")
        with Workbench(args.port, runtime, lan=args.lan, tls=tls) as server:
            print(f"真机自动化工作台 {server.url}", flush=True)
            if server.lan_network:
                print(f"可访问网段 {server.lan_network}", flush=True)
            if args.open:
                threading.Thread(target=webbrowser.open, args=(server.url,), daemon=True).start()
            try:
                if shared_interface:
                    with server.lan_lock:
                        server.set_lan(True, shared_interface)
                    print(f"局域网入口 {server.lan_listener.url}", flush=True)
                server.serve_forever()
            except HTTPError as error:
                parser.exit(1, f"{error}\n")
            except KeyboardInterrupt:
                pass
            finally:
                server.engine.close()
                with server.engine.appium_lock:
                    server.appium.close()


if __name__ == "__main__":
    main()
