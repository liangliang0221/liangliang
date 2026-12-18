"""Execute immutable batches and persist per-case results and evidence."""

import base64
import csv
import importlib.metadata
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from urllib.request import ProxyHandler, Request, build_opener
from urllib.parse import quote
from uuid import uuid4

import device
import project_files
from failure_evidence import capture_failure, step_failure
from run_reports import pytest_results, read_step_report, report_summary, summarize
from store import now


BUILTINS = [
    {"id": "builtin-health", "kind": "case", "engine": "health", "name": "工作台环境自检",
     "module": "运行环境", "version": "", "description": "检查项目配置和 ADB 工具，无需连接设备。", "steps": []},
    {"id": "builtin-smoke", "kind": "case", "engine": "adb", "name": "欢歌启动冒烟",
     "module": "欢歌 App", "version": "", "description": "启动欢歌 App，校验前台应用并保存设备截图。",
     "steps": [{"action": "launch"}, {"action": "wait", "seconds": 2},
               {"action": "expect_app"}, {"action": "screenshot"}]},
]
STATUS_LABELS = {
    "queued": "排队中", "running": "执行中", "passed": "通过", "failed": "失败",
    "cancelled": "已取消", "interrupted": "已中断", "stopped": "已停止", "skipped": "跳过", "partial": "部分通过",
}
STEP_LABELS = {
    "tap": "点击", "swipe": "滑动", "back": "返回", "home": "回到桌面", "wait": "等待",
    "text": "输入文本", "launch": "启动 App", "screenshot": "保存截图", "expect_app": "校验 App 在前台",
}

class RunStopped(Exception):
    pass


def test_project_error():
    root = device.PROJECT
    if not root.is_dir():
        return f"执行电脑无法访问测试项目目录：{root}。请检查连接器旁的 test-project-path.txt 和共享访问权限，或将 KM_PytestAuto 放到 automation-workbench 文件夹旁边。"
    required = ("pytest.ini", "config/activity.yaml", "common/GetDriver.py", "common/Operate.py", "common/ReadFile.py")
    missing = [name for name in required if not (root / name).is_file()]
    if missing:
        return "执行电脑的 KM_PytestAuto 不完整，缺少 " + "、".join(missing) + "。请同步完整测试项目。"
    return ""


def pytest_dependency_error():
    dependencies = {"pytest": "pytest", "allure_pytest": "allure-pytest",
                    "pytest_rerunfailures": "pytest-rerunfailures", "appium": "Appium-Python-Client",
                    "yaml": "PyYAML"}
    missing = [package for module, package in dependencies.items() if importlib.util.find_spec(module) is None]
    if missing:
        return ("执行电脑的 Python 缺少 " + "、".join(missing) + "。"
                "请双击连接器目录中的 install-test-dependencies.cmd，完成后重启连接器。")
    try:
        probe = subprocess.run(
            [sys.executable, "-B", "-c", "from common.ReadFile import ReadFile"],
            cwd=device.PROJECT, env=device.native_environment(), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return f"无法使用 {sys.executable} 检测测试框架的 YAML 读取器。"
    if probe.returncode != 0:
        return (f"测试框架的 YAML 读取器在 {sys.executable} 中加载失败。"
                "请检查该 Python 的 pyyaml-include 安装，并确认执行目录使用新版连接器附带的测试框架。")
    return ""


def safe_batch(run):
    internal = {"cases", "stationId", "stationOwner", "stationComputer", "virtualOwner"}
    return {key: value for key, value in run.items() if key not in internal} | {"caseCount": len(run["cases"])}


def csv_report(runs):
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["批次", "版本", "状态", "用例数", "通过", "失败", "取消", "跳过", "未完成", "通过率", "结论",
                     "创建时间（UTC）", "设备", "批次编号", "统计方式"])

    def cell(value):
        return "'" + value if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")) else value

    for run in runs:
        summary = run.get("summary") or summarize(run)
        writer.writerow([cell(run["name"]), cell(run["version"]), STATUS_LABELS[run["status"]], summary["total"],
                         summary["passed"], summary["failed"],
                         summary["total"] if run["status"] == "cancelled" else 0,
                         summary["skipped"], summary["remaining"], summary["rate"], summary["conclusion"],
                         run["created"], cell(run["serial"]), run["id"],
                         "每步一条用例" if summary.get("unit") == "step" else "按用例"])
    return output.getvalue().encode("utf-8-sig")


class Engine:
    def __init__(self, store, runtime, stations=None):
        self.store = store
        self.runtime = runtime
        self.stations = stations
        self.device_lock = threading.Lock()
        self.appium_lock = threading.Lock()
        self.changed = threading.Event()
        self.stopping = threading.Event()
        self.worker = threading.Thread(target=self.loop, daemon=True)

    def list_library(self, *, include_managed_drafts=False):
        return [*project_files.list_cases(include_managed_drafts=include_managed_drafts), *self.store.library(), *self.builtin_cases()]

    def builtin_cases(self):
        deleted = self.store.deleted_builtin_cases()
        return [case for case in BUILTINS if case["id"] not in deleted]

    def queue(self, name, version, cases, serial, profile=None, parent=None, station=None, *, reruns=None, virtual_owner=None):
        if reruns is not None and (type(reruns) is not int or not 0 <= reruns <= 10):
            raise ValueError("失败重跑次数须为 0 到 10 的整数。")
        profile = profile or {**device.settings(), "projectId": "huange", "projectName": "欢歌 App", "environment": ""}
        if any(case["engine"] != "health" for case in cases):
            if not profile.get("appPackage") or not profile.get("appActivity"):
                raise ValueError("请先在「设备与帮助」配置该项目的 App。")
            with device.use_station(station):
                device.select_device(serial)
        else:
            serial = ""
        needs_appium = any(case["engine"] in ("pytest", "yaml") for case in cases)
        cases = [{**case, "revision": project_files.case_revision(case)} for case in cases]
        run = {"id": uuid4().hex, "name": name, "version": version, "cases": cases, "created": now(),
               "serial": serial, "executionProfile": profile, "parentRunId": parent, "reruns": reruns}
        if station:
            run.update(stationId=station.id, stationName=station.label,
                       stationOwner=station.user_id, stationComputer=station.computer)
        if virtual_owner is not None:
            run.update(virtualOwner=virtual_owner, stationName="后台 Android 模拟器")
        if needs_appium:
            with (station.appium_lock if station else self.appium_lock):
                if station:
                    appium = station.call("appium", action="status", profile=profile, checkProject=True)
                else:
                    if error := test_project_error() or pytest_dependency_error():
                        raise ValueError(error)
                    appium = device.appium_status(profile)
                if not appium["ready"]:
                    if virtual_owner is not None:
                        raise ValueError("后台主机的 Appium 尚未就绪。请在后台主机的「资源与支持」启动 Appium。")
                    raise ValueError("Appium 未就绪，请在「设备与帮助」启动服务。")
                self.store.enqueue(run)
        else:
            self.store.enqueue(run)
        self.changed.set()
        return safe_batch({**run, "status": "queued"})

    def loop(self):
        while not self.stopping.is_set():
            self.changed.clear()
            run = self.store.claim()
            if run:
                self.execute(run)
            else:
                self.changed.wait(1)

    def close(self):
        self.stopping.set()
        self.changed.set()
        self.worker.join(timeout=15)

    def stop_requested(self, run_id):
        return self.stopping.is_set() or bool((self.store.get_run(run_id) or {}).get("stopRequested"))

    def check_stop(self, run_id):
        if self.stop_requested(run_id):
            raise RunStopped("已停止，保留已完成的步骤。")

    def folder(self, run_id, archived=False):
        current = project_files.project_path(f"{project_files.REPORT_DIR}/{run_id}")
        previous = self.runtime / "runs" / run_id
        return previous if archived and not current.exists() and previous.exists() else current

    def delete_artifacts(self, run_id):
        if not re.fullmatch(r"[a-f0-9]{32}", run_id):
            raise ValueError("无效的执行批次。")
        roots = (project_files.project_path(project_files.REPORT_DIR), self.runtime / "runs")
        paths = []
        for root in roots:
            root = root.absolute()
            if root.resolve() != root or root.is_symlink():
                raise ValueError("报告目录位置异常，无法删除批次。")
            folder = root / run_id
            staged = root / f".deleting-{run_id}"
            for path in (folder, staged):
                if path.resolve() != path or path.is_symlink() or (path.exists() and not path.is_dir()):
                    raise ValueError("批次文件目录位置异常，无法删除。")
            if folder.exists() and staged.exists():
                raise ValueError("批次目录与待清理目录同时存在，请检查报告目录。")
            paths.append((folder, staged))
        try:
            for folder, staged in paths:
                if folder.exists():
                    folder.rename(staged)
            for folder, staged in paths:
                if staged.exists():
                    shutil.rmtree(staged)
        except OSError:
            for folder, staged in paths:
                if staged.exists() and not folder.exists():
                    staged.rename(folder)
            raise

    def execute(self, run):
        folder = self.folder(run["id"])
        results = []
        counts = {"passed": 0, "failed": 0, "skipped": 0}
        status = "failed"
        profile = run.get("executionProfile") or device.settings()
        station_id = run.get("stationId")
        station = self.stations.find(identifier=station_id) if station_id else None
        try:
            folder.mkdir(parents=True, exist_ok=True)
            lock = station.device_lock if station else self.device_lock
            with (folder / "execution.log").open("ab", buffering=0) as log, lock, device.use_station(station):
                if station_id and not station:
                    log.write("原测试电脑连接已失效，请重新提交批次。\n".encode())
                    return
                if run["serial"]:
                    try:
                        run["appVersion"] = device.installed_app(run["serial"], profile.get("appPackage", ""))
                    except device.DeviceError as error:
                        run["appVersion"] = {"package": profile.get("appPackage"), "error": str(error)}
                    self.store.update_run(run["id"], appVersion=run["appVersion"])
                for index, case in enumerate(run["cases"], 1):
                    if self.stop_requested(run["id"]):
                        break
                    self.store.update_run(run["id"], progress={"caseIndex": index, "caseName": case["name"]})
                    log.write(f"\n[{index}/{len(run['cases'])}] {case['name']}\n".encode())
                    started = time.monotonic()
                    pictures = []
                    error = None
                    details = {"steps": []}
                    result = "passed"
                    try:
                        if case.get("revision") and case["revision"] != project_files.case_revision(case):
                            raise RuntimeError("用例文件在排队后发生变化，请重新提交批次。")
                        if station:
                            result = self.execute_remote_case(station, case, run, folder, index, log, pictures, details, profile)
                        else:
                            result = self.execute_case(case, run["serial"], folder, index, log, pictures, details,
                                                       run["id"], profile, reruns=run.get("reruns"))
                    except RunStopped as problem:
                        result = "stopped"
                        error = str(problem)
                        log.write((error + "\n").encode())
                        if run["serial"] and case["engine"] not in ("pytest", "yaml"):
                            self.capture_evidence(run["serial"], folder, index, pictures, details, log)
                    except Exception as problem:
                        result = "failed"
                        error = str(problem) or type(problem).__name__
                        log.write(f"失败：{error}\n".encode())
                        if run["serial"] and case["engine"] not in ("pytest", "yaml"):
                            try:
                                self.capture(run["serial"], folder, index, pictures)
                            except (device.DeviceError, OSError):
                                pass
                    if result in counts:
                        counts[result] += 1
                    results.append({"name": case["name"], "module": case.get("module"), "source": case.get("target"),
                                    "status": result, "error": error, "caseId": case["id"], "caseVersion": case.get("version"),
                                    "revision": case.get("revision"), "origin": case.get("origin"), **details,
                                    "screenshots": pictures, "seconds": round(time.monotonic() - started, 2)})
                    temporary = folder / "results.tmp"
                    temporary.write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")
                    for attempt in range(3):
                        try:
                            temporary.replace(folder / "results.json")
                            break
                        except PermissionError:
                            if attempt == 2:
                                raise
                            time.sleep(0.05)
            if self.stopping.is_set():
                status = "interrupted"
            elif self.stop_requested(run["id"]):
                status = "stopped"
            elif counts["failed"]:
                status = "failed"
            elif counts["skipped"]:
                status = "partial" if counts["passed"] else "skipped"
            else:
                status = "passed"
            finish = {**run, "status": status, "counts": counts, "finished": now()}
            (folder / "summary.json").write_text(json.dumps({"summary": report_summary(finish, results), "results": results,
                                                            "appVersion": run.get("appVersion"), "executionProfile": profile,
                                                            "parentRunId": run.get("parentRunId"),
                                                            "caseVersions": case_versions(run)},
                                                            ensure_ascii=False, indent=2), encoding="utf-8")
            self.write_report(folder, finish, results, counts)
        except Exception as error:
            status = "failed"
            print(f"Batch {run['id']} failed: {error}", file=sys.stderr, flush=True)
        finally:
            self.store.finish(run, status, counts)

    def execute_remote_case(self, station, case, run, folder, index, log, pictures, details, profile):
        source = None
        if case["engine"] == "yaml":
            path = project_files.project_path(case["source"])
            if path.stat().st_size > project_files.ARCHIVE_YAML_BYTES:
                raise ValueError("YAML 文件过大。")
            source = path.read_text(encoding="utf-8-sig")
        result = station.call("case", case=case, serial=run["serial"], profile=profile, source=source,
                              index=index, reruns=run.get("reruns"), timeout=940,
                              cancelled=lambda: self.stop_requested(run["id"]))
        details.update(result["details"])
        for filename, encoded in result["artifacts"].items():
            if filename == "execution.log":
                log.write(base64.b64decode(encoded, validate=True))
            elif re.fullmatch(fr"case-{index}-failure-[1-9][0-9]{{0,2}}\.png", filename):
                (folder / filename).write_bytes(base64.b64decode(encoded, validate=True))
            elif re.fullmatch(fr"(?:case-{index}-[1-9][0-9]{{0,2}}\.png|pytest-{index}\.xml|steps-{index}\.jsonl)", filename):
                (folder / filename).write_bytes(base64.b64decode(encoded, validate=True))
                if filename.endswith(".png"):
                    pictures.append(filename)
        if result["status"] == "stopped":
            raise RunStopped(result.get("error") or "已停止，保留已完成的步骤。")
        if result["status"] == "failed":
            error = result.get("error") or "本机用例执行失败。"
            if case["engine"] in ("pytest", "yaml") and "[WinError 267]" in error:
                raise RuntimeError("执行电脑的测试项目目录无效。请检查 KM_PytestAuto 是否完整，并放在连接器的 automation-workbench 文件夹旁边。")
            raise RuntimeError(error)
        return result["status"]

    def execute_case(self, case, serial, folder, index, log, pictures, details, run_id, profile, yaml_source=None, *, reruns=None):
        self.check_stop(run_id)
        if case["engine"] == "health":
            if not device.CONFIG.is_file() or not device.settings().get("appPackage"):
                raise RuntimeError("找不到现有测试项目的 App 配置。")
            if not device.adb_path():
                raise RuntimeError("找不到 ADB 可执行文件。")
            log.write(f"已找到测试项目配置和 ADB · Python {sys.version.split()[0]}\n".encode())
            return "passed"

        device.select_device(serial)
        if case["engine"] in ("pytest", "yaml"):
            report_file = folder / f"pytest-{index}.xml"
            evidence = folder / f"case-{index}-1.png"
            try:
                self.pytest(case, serial, folder, index, log, run_id, profile, yaml_source=yaml_source, reruns=reruns)
            finally:
                details["tests"] = pytest_results(report_file)
                details["steps"] = read_step_report(folder / f"steps-{index}.jsonl")
                failures = read_step_report(folder / f"failures-{index}.jsonl")
                if failures:
                    details["failureEvidence"] = failures
                if evidence.is_file():
                    pictures.append(evidence.name)
                elif not details["tests"] or any(test["status"] != "skipped" for test in details["tests"]):
                    details["evidenceWarning"] = "会话关闭前未能取得目标 App 的截图。"
                    log.write((details["evidenceWarning"] + "\n").encode())
            if details["tests"] and all(test["status"] == "skipped" for test in details["tests"]):
                return "skipped"
            return "passed"

        for attempt in range((reruns or 0) + 1):
            try:
                self.execute_adb_steps(case, serial, folder, index, log, pictures, details, run_id, profile,
                                       case_attempt=attempt + 1)
            except (device.DeviceError, OSError):
                if attempt == (reruns or 0):
                    raise
                log.write(f"用例失败，3 秒后从头重跑（第 {attempt + 1} 次重跑）。\n".encode())
                self.wait_for_run(run_id, 3)
                details["steps"].clear()
                for filename in pictures:
                    (folder / filename).unlink(missing_ok=True)
                pictures.clear()
            else:
                break
        if not pictures:
            self.capture_evidence(serial, folder, index, pictures, details, log)
        return "passed"

    def wait_for_run(self, run_id, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.check_stop(run_id)
            self.stopping.wait(min(.2, max(0, deadline - time.monotonic())))
        self.check_stop(run_id)

    def execute_adb_steps(self, case, serial, folder, index, log, pictures, details, run_id, profile, *, case_attempt=1):
        for position, step in enumerate(case["steps"], 1):
            self.check_stop(run_id)
            action = step["action"]
            label = STEP_LABELS[action]
            step_result = {"name": f"{position}. {label}", "status": "failed"}
            details["steps"].append(step_result)
            self.store.update_run(run_id, progress={"caseIndex": index, "caseName": case["name"],
                                                    "step": {"number": position, "name": label}})
            log.write(f"  {position:02}  {label}\n".encode())
            try:
                for attempt in range(2):
                    self.check_stop(run_id)
                    try:
                        if action == "screenshot":
                            self.capture(serial, folder, index, pictures)
                        elif action == "wait":
                            self.wait_for_run(run_id, step["seconds"])
                        else:
                            device.perform(serial, step, profile)
                    except (device.DeviceError, OSError) as error:
                        hidden = (step["value"], step["value"].replace(" ", "%s")) if action == "text" else ()
                        failure = step_failure(error, {**step_result, "number": position, "kind": action},
                                               case_attempt, attempt + 1, hidden)
                        capture_failure(folder / f"failures-{index}.jsonl", failure, lambda: device.screenshot(serial))
                        details.setdefault("failureEvidence", []).append(failure)
                        if attempt:
                            step_result["actual"] = failure["error"]
                            raise
                        step_result["retries"] = 1
                        log.write(f"  步骤 {position} 失败，重试当前步骤。\n".encode())
                    else:
                        break
            except RunStopped:
                step_result["status"] = "stopped"
                raise
            step_result["status"] = "passed"

    def capture_evidence(self, serial, folder, index, pictures, details, log):
        try:
            self.capture(serial, folder, index, pictures)
        except (device.DeviceError, OSError) as error:
            details["evidenceWarning"] = f"未能保存结束截图：{error}"
            log.write((details["evidenceWarning"] + "\n").encode())

    @staticmethod
    def capture(serial, folder, index, pictures):
        filename = f"case-{index}-{len(pictures) + 1}.png"
        (folder / filename).write_bytes(device.screenshot(serial))
        pictures.append(filename)

    def pytest(self, case, serial, folder, index, log, run_id, profile, yaml_source=None, *, reruns=None):
        if error := test_project_error() or pytest_dependency_error():
            raise RuntimeError(error)
        service = device.appium_status(profile)
        if not service["ready"]:
            raise RuntimeError("Appium 尚未就绪。")
        stop_file = folder / "stop.requested"
        session_file = folder / f"appium-session-{index}.txt"
        env = dict(device.native_environment(), WORKBENCH_ANDROID_SERIAL=serial,
                   WORKBENCH_STEP_REPORT=str(folder / f"steps-{index}.jsonl"),
                   WORKBENCH_FAILURE_REPORT=str(folder / f"failures-{index}.jsonl"),
                   WORKBENCH_STEP_PROGRESS=str(folder / f"progress-{index}.json"),
                   WORKBENCH_STOP_FILE=str(stop_file), WORKBENCH_APPIUM_SESSION=str(session_file),
                   WORKBENCH_APPIUM_EVIDENCE=str(folder / f"case-{index}-1.png"),
                   WORKBENCH_APP_PACKAGE=profile.get("appPackage", ""),
                   WORKBENCH_APP_ACTIVITY=profile.get("appActivity", ""), WORKBENCH_APPIUM_URL=service["url"])
        if env.get("WORKBENCH_TEST_PROJECT"):
            env["WORKBENCH_TEST_LOG_DIR"] = str(folder)
        env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(device.ROOT), env.get("PYTHONPATH"))))
        if case["engine"] == "yaml":
            source = yaml_source if yaml_source else project_files.project_path(case["source"])
            if not source.is_file():
                raise RuntimeError(f"找不到用例文件 {case['source']}。")
            env.update(WORKBENCH_CASE_YAML=str(source), WORKBENCH_CASE_TITLE=case["name"])
            target = str(device.ROOT / "yaml_case.py")
        else:
            target = case.get("target", "testcase/test_All.py::TestAll::test_case_001")
            source = project_files.project_path(target.split("::", 1)[0])
            if not source.is_file():
                raise RuntimeError(f"找不到 Pytest 文件 {target.split('::', 1)[0]}。")
        log.write(f"用例来源：{case.get('target') or target}\n".encode())
        command = [sys.executable, "-m", "pytest", "--color=no", "-p", "no:cacheprovider",
                   "-p", "allure_pytest", "-p", "rerunfailures", "-p", "workbench_pytest",
                   "-c", str(device.PROJECT / "pytest.ini"), target,
                   f"--junitxml={folder / f'pytest-{index}.xml'}", f"--alluredir={folder / f'allure-{index}'}"]
        if reruns is not None:
            command.extend(("--reruns", str(reruns)))
        with subprocess.Popen(command, cwd=device.PROJECT, env=env, stdout=log, stderr=subprocess.STDOUT) as process:
            deadline = time.monotonic() + 900
            stop_deadline = None
            while process.poll() is None:
                if stop_deadline is None and self.stop_requested(run_id):
                    stop_file.touch()
                    stop_deadline = time.monotonic() + 6
                if time.monotonic() > (stop_deadline or deadline):
                    process.kill()
                    process.wait()
                    if session_file.is_file():
                        endpoint = service["url"] + "/session/" + quote(session_file.read_text(encoding="utf-8").strip(), safe="")
                        try:
                            with build_opener(ProxyHandler({})).open(Request(endpoint, method="DELETE"), timeout=3):
                                pass
                        except OSError:
                            log.write("无法立即释放 Appium 会话，等待服务自行超时清理。\n".encode())
                    if stop_deadline is not None:
                        raise RunStopped("执行已停止，已保存此前的步骤。")
                    raise RuntimeError("Pytest 执行中断或超时。")
                time.sleep(.25)
            if stop_deadline is not None or self.stop_requested(run_id):
                raise RunStopped("执行已停止，已保存此前的步骤。")
            if process.returncode:
                raise RuntimeError(f"Pytest 返回 {process.returncode}，详见执行日志。")

    @staticmethod
    def write_report(folder, run, results, counts):
        (folder / "report.xml").write_bytes(Engine.report_xml(run, results, counts))

    @staticmethod
    def report_xml(run, results, counts):
        skipped = sum(result["status"] in ("skipped", "stopped") for result in results)
        root = ET.Element("testsuite", name=run["name"], tests=str(len(results)), failures=str(counts["failed"]),
                          skipped=str(skipped))
        for result in results:
            case = ET.SubElement(root, "testcase", name=result["name"], time=str(result["seconds"]))
            if result["status"] == "failed":
                failure = [test["message"] for test in result.get("tests", []) if test["status"] == "failed" and test["message"]]
                ET.SubElement(case, "failure").text = "\n".join(failure) or result.get("error")
            elif result["status"] in ("skipped", "stopped"):
                ET.SubElement(case, "skipped")
        return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def environment():
    adb_error = ""
    try:
        connected = device.devices()
    except device.DeviceError as error:
        connected = []
        adb_error = str(error)
    try:
        pytest_version = importlib.metadata.version("pytest")
    except importlib.metadata.PackageNotFoundError:
        pytest_version = ""
    return {"adb": bool(device.adb_path()), "adbError": adb_error, "devices": connected,
            "package": device.settings().get("appPackage", ""),
            "pytest": pytest_version}


def case_versions(run):
    return [{"id": item["id"], "name": item["name"], "source": item.get("source"),
             "version": item.get("version"), "revision": item.get("revision"), "origin": item.get("origin")}
            for item in run["cases"]]
