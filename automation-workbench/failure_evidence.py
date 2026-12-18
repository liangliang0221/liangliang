"""Record failed attempts separately from a case's final result."""

import json
import re
from pathlib import Path
from traceback import extract_tb


PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_SCREENSHOTS = 20
SENSITIVE_INPUT = re.compile(r"(输入(?:测试)?(?:手机号|手機號|密码|密碼|验证码|驗證碼))\s*[:：]?\s*\S+")
_sensitive_values = set()


def remember_sensitive_inputs(values):
    _sensitive_values.update(value for value in values if value)


def evidence_text(value, hidden=(), limit=1500):
    text = SENSITIVE_INPUT.sub(r"\1 ••••", str(value))
    for secret in sorted(_sensitive_values.union(hidden), key=len, reverse=True):
        if secret:
            text = text.replace(secret, "••••")
    return text[:limit]


def step_failure(problem, step, case_attempt, step_attempt, hidden=()):
    error = evidence_text(str(problem) or type(problem).__name__, hidden)
    frames = extract_tb(problem.__traceback__)[-4:]
    locations = [f"{Path(frame.filename).name}:{frame.lineno} {frame.name}" for frame in frames]
    return {
        "kind": "step",
        "caseAttempt": case_attempt,
        "stepAttempt": step_attempt,
        "step": {key: evidence_text(value, hidden, 500) if isinstance(value, str) else value
                 for key, value in step.items() if key in ("name", "group", "number", "kind", "expected")},
        "error": error,
        "log": evidence_text("\n".join([*locations, f"{type(problem).__name__}: {error}"]), hidden, 2500),
    }


def capture_failure(report, event, screenshot=None):
    """Append the event even when its optional device screenshot is unavailable."""
    try:
        existing = report.read_bytes().count(b"\n") if report.is_file() else 0
        if existing < MAX_SCREENSHOTS and screenshot is not None:
            try:
                image = screenshot()
                if image and image.startswith(PNG_SIGNATURE):
                    index = report.stem.removeprefix("failures-")
                    path = report.with_name(f"case-{index}-failure-{existing + 1}.png")
                    path.write_bytes(image)
                    event["screenshot"] = path.name
            except Exception as error:
                print(f"未能保存失败截图（{type(error).__name__}）。", flush=True)
        with report.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(event, ensure_ascii=False) + "\n")
    except OSError as error:
        print(f"未能写入失败记录（{type(error).__name__}）。", flush=True)
