"""Save Pytest failure evidence before another attempt clears the live files."""

import os
from pathlib import Path

import pytest

from failure_evidence import capture_failure, evidence_text


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_setup(item):
    stop_file = Path(os.environ["WORKBENCH_STOP_FILE"])
    if stop_file.is_file():
        pytest.exit("执行已停止。", returncode=2)

    report = Path(os.environ["WORKBENCH_STEP_REPORT"])
    attempt = getattr(item, "execution_count", 1)
    os.environ["WORKBENCH_CASE_ATTEMPT"] = str(attempt)
    item.workbench_failures = []
    evidence = Path(os.environ["WORKBENCH_APPIUM_EVIDENCE"])
    item.workbench_evidence_stamp = screenshot_stamp(evidence)
    if attempt == 1:
        item.workbench_step_offset = report.stat().st_size if report.is_file() else 0
        return

    # Discard only this test's previous attempt, retaining earlier tests in the same invocation.
    if report.is_file():
        with report.open("r+b") as stream:
            stream.truncate(item.workbench_step_offset)
    for variable in ("WORKBENCH_STEP_PROGRESS", "WORKBENCH_APPIUM_EVIDENCE", "WORKBENCH_APPIUM_SESSION"):
        Path(os.environ[variable]).unlink(missing_ok=True)
    print(f"Pytest 正在重跑 {item.name}（第 {attempt} 次执行）。", flush=True)


def screenshot_stamp(path):
    try:
        photo = path.stat()
        return photo.st_mtime_ns, photo.st_size
    except OSError:
        return None


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    destination = os.environ.get("WORKBENCH_FAILURE_REPORT")
    if not destination or not hasattr(item, "workbench_failures"):
        return

    if report.failed and call.excinfo is not None:
        crash = getattr(report.longrepr, "reprcrash", None)
        problem = call.excinfo.value
        message = evidence_text(str(problem) or type(problem).__name__)
        location = f"{Path(crash.path).name}:{crash.lineno}" if crash else report.when
        item.workbench_failures.append({
            "kind": "case",
            "caseAttempt": getattr(item, "execution_count", 1),
            "phase": report.when,
            "test": evidence_text(item.name, limit=300),
            "error": message,
            "log": evidence_text(f"{location}\n{type(problem).__name__}: {message}", limit=2500),
        })

    if report.when == "teardown" and item.workbench_failures:
        evidence = Path(os.environ["WORKBENCH_APPIUM_EVIDENCE"])
        def screenshot():
            if screenshot_stamp(evidence) != item.workbench_evidence_stamp:
                return evidence.read_bytes()

        for event in item.workbench_failures:
            capture_failure(Path(destination), event, screenshot)
