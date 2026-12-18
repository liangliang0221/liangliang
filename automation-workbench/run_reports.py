"""Summarize the recorded outcomes of a test batch."""

from datetime import datetime
import json
import re
import time
import xml.etree.ElementTree as ET

import project_files


LOGIN_TARGET = "testcase/test_All.py::TestAll::test_case_001"
FAILURE_SCREENSHOT = r"case-[1-9][0-9]{0,2}-failure-[1-9][0-9]{0,2}\.png"
RUN_SCREENSHOT = rf"(?:case-\d{{1,3}}-\d{{1,3}}\.png|{FAILURE_SCREENSHOT})"
LEGACY_EVENT = re.compile(r"^\[[^\]\n]+\] - \[(?:INFO|WARNING|ERROR)\] - (.+)$")
SENSITIVE_INPUT = re.compile(r"(输入(?:测试)?(?:手机号|手機號|密码|密碼|验证码|驗證碼))\s*[:：]?\s*\S+")


def mask_input(text):
    return SENSITIVE_INPUT.sub(r"\1 ••••", text)


def read_step_report(path):
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    steps = []
    for line in lines:
        try:
            steps.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return steps


def case_log_sections(path):
    sections = {}
    current = None
    try:
        with path.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                header = re.match(r"^\[(\d+)/\d+\] ", line)
                if header:
                    current = sections.setdefault(int(header[1]), [])
                elif current is not None and (entry := LEGACY_EVENT.match(line)):
                    current.append(entry[1])
    except OSError:
        pass
    return sections


def case_step_groups(case):
    target = case.get("target")
    if target == LOGIN_TARGET or case.get("id") == "builtin-pytest":
        sources = ("data/login/login.yaml", "data/login/rename.yaml")
    elif case.get("engine") == "yaml" and case.get("source"):
        sources = (case["source"],)
    else:
        return
    for source in sources:
        try:
            document = project_files.read_yaml(project_files.project_path(source).read_text(encoding="utf-8-sig"))
            group = document["testinfo"][0]["title"]
            steps = document["testcase"]
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
        if isinstance(steps, list):
            yield source, group, steps


def legacy_steps(case, events):
    observations = []
    check_pass = "当前页面存在此元素："
    check_fail = "当前页面不存在此元素："
    skipped = "元素不存在，跳过该步骤："
    operation = "操作："
    action_failure = "操作失败"
    event_prefixes = (check_pass, check_fail, skipped, operation)
    for event in events:
        if event.startswith(event_prefixes):
            prefix = next(prefix for prefix in event_prefixes if event.startswith(prefix))
            observations.append((prefix, event[len(prefix):]))
        elif event.startswith("执行失败：文件位置：") and observations and observations[-1][0] == operation:
            name = event.partition(",操作：")[2]
            if mask_input(name) == mask_input(observations[-1][1]):
                observations[-1] = (action_failure, name)
        elif re.match(r"[强強]制等待5[Ss]$", event):
            observations.append(("sleep", ""))

    position = 0
    steps = []
    for source, group, steps_in_source in case_step_groups(case):
        for number, item in enumerate(steps_in_source, 1):
            if not isinstance(item, dict) or position == len(observations):
                break
            name = str(item.get("path", ""))
            action = item.get("operate_type")
            event, value = observations[position]
            status, actual = "unverified", "日志中未找到可对应的步骤结果。"
            expected = item.get("expected") or (name if action == "check" else "")
            locator = str(item.get("element_info", ""))
            if item.get("find_type") == "name":
                locator = f"//*[@text='{locator}']"
            elif item.get("find_type") == "contains_name":
                locator = f"//*[@contains(text(),'{locator}']"
            if action == "check" and event in (check_pass, check_fail) and locator and locator == value:
                position += 1
                status = "passed" if event == check_pass else "failed"
                actual = "已找到目标元素。" if status == "passed" else "未找到目标元素。"
            elif action == "sleep" and event == "sleep":
                times = item.get("times", 1)
                expected_count = times if type(times) is int and times > 0 else 1
                completed = 0
                while completed < expected_count and position < len(observations) and observations[position][0] == "sleep":
                    completed += 1
                    position += 1
                if completed == expected_count:
                    status = "passed"
                actual = f"日志记录等待 {completed * 5} 秒。"
            elif mask_input(name) == mask_input(value) and event in (operation, skipped, action_failure):
                position += 1
                status, actual = {
                    skipped: ("skipped", "可选入口未出现，已跳过。"),
                    action_failure: ("failed", "日志记录了操作失败。"),
                    operation: ("recorded", "日志记录了此操作。"),
                }[event]
            steps.append({"name": mask_input(name), "number": number, "group": group, "source": source,
                          "kind": action, "status": status, "actual": actual, "expected": mask_input(str(expected))})
    later_step_logged = False
    # These actions stopped the YAML execution if they failed. A later matched step
    # confirms the call returned, even though the older log only recorded its start.
    for step in reversed(steps):
        if later_step_logged and step["status"] == "recorded" and step["kind"] in ("click", "click_if_exist", "clear", "send_keys"):
            step.update(status="passed", actual="此操作完成后继续执行了后续步骤。")
        later_step_logged |= step["status"] != "unverified"
    return steps


def load_results(run, folder):
    result_file = folder / "results.json"
    for attempt in range(3):
        try:
            results = json.loads(result_file.read_text(encoding="utf-8"))
            break
        except FileNotFoundError:
            return []
        except PermissionError:
            # Windows may temporarily deny reads while the worker swaps in the new file.
            if attempt == 2:
                raise
            time.sleep(0.05)
    events = None
    for index, (case, result) in enumerate(zip(run["cases"], results), 1):
        if not result.get("source"):
            result["source"] = case.get("target") or case.get("source")
        if not result.get("module"):
            result["module"] = case.get("module")
        if not result.get("tests") and case.get("engine") in ("pytest", "yaml"):
            result["tests"] = pytest_results(folder / f"pytest-{index}.xml")
        if not result.get("steps") and case.get("engine") in ("pytest", "yaml"):
            if events is None:
                events = case_log_sections(folder / "execution.log")
            steps = legacy_steps(case, events.get(index, []))
            if steps:
                result.update(steps=steps, stepSource="legacy")
        failed = next((step for step in result.get("steps", []) if step.get("kind") == "check" and step["status"] == "failed"), None)
        if failed:
            result["status"] = "failed"
            result["error"] = f"{failed['name']}。{failed['actual']}" if result.get("stepSource") == "legacy" else failed["actual"]
    return results


def corrected_run(run, results):
    if run["status"] not in ("passed", "partial", "skipped") or not any(result["status"] == "failed" for result in results):
        return run
    counts = {key: sum(result["status"] == key for result in results) for key in ("passed", "failed", "skipped")}
    return {**run, "status": "failed", "counts": counts}


def pytest_results(path):
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError):
        return []
    results = []
    for test in root.iter("testcase"):
        issue = test.find("failure")
        status = "failed"
        if issue is None:
            issue = test.find("error")
        if issue is None:
            issue = test.find("skipped")
            status = "skipped" if issue is not None else "passed"
        name = ".".join(part for part in (test.get("classname"), test.get("name")) if part)
        results.append({"name": name, "status": status, "time": test.get("time"),
                        "message": issue.get("message", "")[:1500] if issue is not None else "",
                        "detail": (issue.text or "").strip()[-10000:] if issue is not None else ""})
    return results


def summarize(run, results=()):
    total = run.get("caseCount") if "caseCount" in run else len(run["cases"])
    counts = run.get("counts") or {}
    counts = {key: counts.get(key, 0) for key in ("passed", "failed", "skipped")}
    if results:
        counts = {key: sum(result["status"] == key for result in results) for key in counts}
    remaining = max(0, total - sum(counts.values()))
    statuses = {
        "queued": "批次排队中，等待执行。",
        "running": "批次正在执行，最终结论待定。",
        "cancelled": f"批次已取消，{remaining} 条用例未执行。",
        "interrupted": f"批次已中断，{remaining} 条用例没有完成。",
        "stopped": f"批次已停止，{remaining} 条用例没有完成。",
        "passed": f"全部 {counts['passed']} 条用例通过。",
        "failed": f"{counts['failed']} 条用例失败，需要复核失败项。" if counts["failed"] else "批次异常结束，请查看日志。",
        "partial": f"{counts['passed']} 条通过，{counts['skipped']} 条跳过，需补测跳过项。",
        "skipped": f"{counts['skipped']} 条用例均被跳过，需补测后判定。",
    }
    duration = None
    if run.get("started") and run.get("finished"):
        duration = round(max(0, (datetime.fromisoformat(run["finished"]) - datetime.fromisoformat(run["started"])).total_seconds()), 1)
    return {**counts, "total": total, "remaining": remaining, "duration": duration,
            "rate": round(counts["passed"] * 100 / total, 1) if total else None,
            "conclusion": statuses[run["status"]]}


def report_summary(run, results):
    summary = summarize(run, results)
    cases = run["cases"]
    plans = [case.get("stepCount") or len(case.get("steps", [])) or
             sum(len(steps) for _, _, steps in case_step_groups(case)) for case in cases]
    if not any(plans) and not any(result.get("steps") for result in results):
        return {**summary, "unit": "case"}

    counts = dict.fromkeys(("passed", "failed", "skipped", "remaining"), 0)
    for index, planned in enumerate(plans):
        result = results[index] if index < len(results) else {}
        steps = result.get("steps") or []
        if planned or steps:
            for step in steps:
                status = step["status"]
                counts[status if status in counts else "remaining"] += 1
            unrun = "skipped" if result.get("status") == "skipped" else "remaining"
            counts[unrun] += max(0, planned - len(steps))
        else:
            status = result.get("status")
            counts[status if status in counts else "remaining"] += 1

    total = sum(counts.values())
    parts = [f"共 {total} 条用例", f"{counts['passed']} 条通过", f"{counts['failed']} 条失败"]
    if counts["skipped"]:
        parts.append(f"{counts['skipped']} 条跳过")
    if counts["remaining"]:
        parts.append(f"{counts['remaining']} 条未完成或待核对")
    conclusion = "，".join(parts) + "。"
    if run["status"] in ("queued", "running", "cancelled", "interrupted", "stopped"):
        conclusion = summary["conclusion"].split("，")[0].rstrip("。") + "。" + conclusion
    elif run["status"] == "failed" and not counts["failed"]:
        conclusion = "批次失败，详见用例执行记录。" + conclusion
    return {**summary, **counts, "unit": "step", "total": total,
            "rate": round(counts["passed"] * 100 / total, 1) if total else None, "conclusion": conclusion}
