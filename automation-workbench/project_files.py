"""File-backed cases and artifacts shared with KM_PytestAuto."""

import ast
import base64
import hashlib
import io
import json
import logging
import re
import shutil
import tempfile
import tokenize
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from device import PROJECT


MANUAL_DIR = "data/generated/manual"
YAML_DIR = "data/generated/automation"
CONVERSION_DIR = "data/generated/conversions"
REPORT_DIR = "ouput/workbench"
MODULE_NAMES = {"activity": "活动中心", "bounty": "赏金擂主", "login": "登录与账号", "home": "首页",
                "message": "消息", "party": "派对与房间", "property": "资产", "sing": "唱歌"}
ARCHIVE_ID = r"\d{8}-\d{6}-[A-Z0-9]{2,12}-[a-f0-9]{8}"
LOCATORS = {"id", "xpath", "name", "contains_name", "android_uiautomator", "ids", "class_name"}
ARCHIVE_YAML_BYTES = 16 * 1024 * 1024
ARCHIVE_YAML_STEPS = 12_000
HUANGE_LOGIN_FIELDS = {"phone": "activity_account_login_phone_number", "password": "activity_account_login_password"}
CHECK_LOCATORS = LOCATORS - {"ids", "class_name"}
OPERATION_KEYS = {
    "click": ("element_info", "find_type"),
    "click_if_exist": ("element_info", "find_type"),
    "check": ("element_info", "find_type"),
    "clear": ("element_info", "find_type"),
    "long_press": ("element_info", "find_type"),
    "send_keys": ("element_info", "find_type", "send_content"),
    "sleep": ("times",),
    "back": ("times",),
    "keycode": ("times",),
    "swipe_up": ("times",),
    "swipe_down": ("times",),
    "swipe_left": ("times",),
    "swipe_right": ("times",),
    "element_swipe": ("element_info", "find_type", "end_element_info", "end_find_type"),
    "swipe_px": ("element_info", "find_type", "end_element_info", "end_find_type", "times"),
    "swipe_pt": ("element_info", "find_type", "end_element_info", "end_find_type", "times"),
}


def within(path, directory):
    return path.resolve().is_relative_to(directory.resolve())


def project_path(relative):
    path = PROJECT / relative
    if not within(path, PROJECT):
        raise ValueError("文件路径超出测试项目。")
    return path


def case_record(path, name, engine, selector="", **fields):
    source = path.relative_to(PROJECT).as_posix()
    target = f"{source}::{selector}" if selector else source
    case_id = "file-" + hashlib.sha256(target.encode()).hexdigest()[:32]
    return {"id": case_id, "kind": "case", "engine": engine, "name": name, "module": MODULE_NAMES.get(path.parent.name, path.parent.name),
            "version": "", "description": "", "steps": [], "source": source, "target": target, **fields}


def pytest_functions(tree):
    for node in tree.body:
        owner = node if isinstance(node, ast.ClassDef) and node.name.lower().startswith("test") else None
        for entry in (owner.body if owner else [node]):
            if isinstance(entry, ast.FunctionDef) and entry.name.startswith("test"):
                selector = f"{owner.name}::{entry.name}" if owner else entry.name
                yield selector, entry, owner


def pytest_cases():
    folder = project_path("testcase")
    for path in sorted(folder.rglob("*.py")):
        if not (path.stem.startswith("test") or path.stem.endswith("_test")) or not within(path, folder):
            continue
        try:
            with tokenize.open(path) as source:
                tree = ast.parse(source.read())
        except (OSError, SyntaxError, UnicodeError):
            continue
        for selector, entry, _ in pytest_functions(tree):
            title = entry.name
            for decorator in entry.decorator_list:
                if (isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Attribute)
                        and decorator.func.attr == "title" and decorator.args
                        and isinstance(decorator.args[0], ast.Constant) and isinstance(decorator.args[0].value, str)):
                    title = decorator.args[0].value
                    break
            description = ""
            if path.name == "test_All.py" and selector == "TestAll::test_case_001":
                title = "欢歌登录与改昵称"
                description = "执行原项目综合用例，会修改测试账号昵称。"
            module = MODULE_NAMES.get(path.parent.name, "综合流程" if path.parent == folder else path.parent.name)
            yield case_record(path, title, "pytest", selector, description=description, module=module)


def delete_pytest_case(path, selector):
    raw = path.read_bytes()
    encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
    source = raw.decode(encoding)
    tree = ast.parse(source)
    functions = list(pytest_functions(tree))
    matches = [(entry, owner) for name, entry, owner in functions if name == selector]
    if len(matches) != 1:
        raise ValueError("Pytest 文件中的用例已更改，请刷新文件列表。")
    other_tests = sum(isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test")
                      for node in ast.walk(tree))
    if len(functions) == 1 and other_tests == 1:
        path.unlink()
        return

    entry, owner = matches[0]
    first = entry.lineno
    if entry.decorator_list:
        decorators = [token.start[0] for token in tokenize.generate_tokens(io.StringIO(source, newline=None).readline)
                      if token.string == "@" and token.start[1] == entry.col_offset and token.start[0] < entry.lineno]
        first = decorators[-len(entry.decorator_list)]
    lines = io.StringIO(source, newline="").readlines()
    replacement = []
    if owner and len(owner.body) == 1:
        indentation = lines[entry.lineno - 1][:entry.col_offset]
        newline = "\r\n" if lines[first - 1].endswith("\r\n") else "\n"
        replacement.append(indentation + "pass" + newline)
    updated = "".join([*lines[:first - 1], *replacement, *lines[entry.end_lineno:]])
    ast.parse(updated)
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as output:
        staged = Path(output.name)
        try:
            output.write(updated.encode(encoding))
        except BaseException:
            output.close()
            staged.unlink(missing_ok=True)
            raise
    try:
        if path.read_bytes() != raw:
            raise ValueError("Pytest 文件已在其他地方修改，请刷新文件列表。")
        staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)


def read_yaml(text):
    import yaml
    try:
        content = yaml.safe_load(text)
    except (yaml.YAMLError, RecursionError) as error:
        raise ValueError("YAML 格式有误，请检查缩进、键名和引号。") from error
    if not isinstance(content, dict):
        raise ValueError("YAML 须包含 testinfo 和 testcase。")
    return content


def restore_yaml_association(source, content, original):
    import yaml

    previous = read_yaml(original).get("workbench")
    previous = previous if isinstance(previous, dict) else {}
    submitted = content.get("workbench")
    metadata = dict(submitted) if isinstance(submitted, dict) else dict(previous)
    for key in ("projectId", "origin", "conversionMode"):
        if key in previous:
            metadata[key] = previous[key]
        else:
            metadata.pop(key, None)
    if metadata == submitted or (not metadata and "workbench" not in content):
        return source
    if metadata:
        content["workbench"] = metadata
    else:
        content.pop("workbench", None)
    return yaml.safe_dump(content, allow_unicode=True, sort_keys=False)


def resolve_huange_credential(reference, element_id, package):
    suffix = HUANGE_LOGIN_FIELDS.get(reference) if isinstance(reference, str) else None
    if not suffix or package != "com.subto.osqui" or element_id != f"{package}:id/{suffix}":
        raise ValueError("测试账号引用与登录输入框不匹配。")
    source = project_path("data/login/login.yaml")
    try:
        steps = read_yaml(source.read_text(encoding="utf-8-sig"))["testcase"]
        values = [step.get("send_content") for step in steps
                  if step.get("operate_type") == "send_keys" and step.get("find_type") == "id"
                  and step.get("element_info") == element_id]
    except FileNotFoundError as error:
        raise ValueError("缺少 KM_PytestAuto/data/login/login.yaml。") from error
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise ValueError("无法读取 KM_PytestAuto/data/login/login.yaml 的登录步骤。") from error
    if len(values) != 1 or not isinstance(values[0], str) or not values[0]:
        field = "测试手机号" if reference == "phone" else "测试密码"
        raise ValueError(f"KM_PytestAuto/data/login/login.yaml 缺少唯一的{field}。")
    return values[0]


def is_archive_conversion(origin):
    return isinstance(origin, dict) and bool(origin.get("caseCodes"))


def yaml_case(path):
    legacy_conversion = path.parent == project_path(CONVERSION_DIR)
    size = path.stat().st_size
    if size > ARCHIVE_YAML_BYTES:
        return None
    content = read_yaml(path.read_text(encoding="utf-8-sig"))
    steps = content.get("testcase")
    info = content.get("testinfo")
    if (not isinstance(info, list) or not info or not isinstance(info[0], dict)
            or not isinstance(steps, list) or not steps
            or not all(isinstance(step, dict) and isinstance(step.get("operate_type"), str) for step in steps)):
        return None
    title = info[0].get("title")
    meta = content.get("workbench")
    meta = meta if isinstance(meta, dict) else {}
    defaults = {"yaml_login": "登录与账号", "yaml_quick_ask": "咨询与反馈"}
    module = defaults.get(path.stem, MODULE_NAMES.get(path.parent.name, path.parent.name))
    origin = meta.get("origin")
    converted = legacy_conversion or bool(meta.get("conversionMode") and is_archive_conversion(origin))
    archived = converted and is_archive_conversion(origin)
    if size > 1_000_000 and not archived:
        return None
    problem = ""
    if converted:
        try:
            validate_yaml_steps(steps, limit=ARCHIVE_YAML_STEPS if archived else 200)
        except ValueError as error:
            problem = str(error)
    return case_record(path, title if isinstance(title, str) and title.strip() else path.stem, "yaml",
                       managed=converted or path.parent == project_path(YAML_DIR),
                       stepCount=len(steps), description=str(meta.get("description") or ""),
                       version=str(meta.get("version") or ""), module=str(meta.get("module") or module),
                       projectId=meta.get("projectId") or "huange", origin=origin,
                       draft=bool(problem), problem=problem, converted=converted,
                       conversionMode=(meta.get("conversionMode") or "local") if converted else "")


def yaml_cases():
    folder = project_path("data")
    paths = sorted([*folder.rglob("*.yaml"), *folder.rglob("*.yml")])
    for path in paths:
        if not within(path, folder):
            continue
        try:
            case = yaml_case(path)
        except (OSError, UnicodeError, ValueError):
            continue
        if case:
            yield case


def list_cases(*, include_managed_drafts=False):
    yaml = (case for case in yaml_cases() if not case["draft"] or (include_managed_drafts and case["managed"]))
    return [*pytest_cases(), *yaml, *reviewed_cases()]


def file_case(case_id):
    return next((case for case in list_cases() if case["id"] == case_id), None)


def append_yaml_step(text, title, step):
    import yaml
    if not isinstance(text, str) or len(text.encode("utf-8")) > ARCHIVE_YAML_BYTES:
        raise ValueError("YAML 文件须在 16 MB 以内。")
    content = read_yaml(text) if text.strip() else {"testinfo": [{"title": title or "未命名用例"}], "testcase": []}
    metadata = content.get("workbench")
    archived = isinstance(metadata, dict) and is_archive_conversion(metadata.get("origin"))
    if not archived and len(text) > 60_000:
        raise ValueError("YAML 须在 60,000 字以内。")
    steps = content.get("testcase")
    limit = ARCHIVE_YAML_STEPS if archived else 200
    if not isinstance(steps, list) or len(steps) >= limit:
        raise ValueError(f"testcase 须为列表，并支持最多 {limit} 个步骤。")
    steps.append(step)
    result = yaml.safe_dump(content, allow_unicode=True, sort_keys=False)
    if archived and len(result.encode("utf-8")) > ARCHIVE_YAML_BYTES:
        raise ValueError("添加步骤后的 YAML 超过 16 MB。")
    if not archived and len(result) > 60_000:
        raise ValueError("添加步骤后的 YAML 超过 60,000 字。")
    return result


def validate_yaml_steps(steps, *, limit=200):
    if not isinstance(steps, list) or not 1 <= len(steps) <= limit:
        raise ValueError(f"testcase 须包含 1 到 {limit} 个步骤。")
    for number, step in enumerate(steps, 1):
        action = step.get("operate_type") if isinstance(step, dict) else None
        if action == "pending":
            raise ValueError(f"第 {number} 步待补全，请查看 YAML 中该步骤记录的原因。")
        if not isinstance(action, str) or action not in OPERATION_KEYS:
            raise ValueError(f"第 {number} 步的 operate_type 不受现有项目支持。")
        required = OPERATION_KEYS[action]
        if "check_attribute" in step or "check_value" in step:
            if (action != "check" or step.get("check_attribute") not in ("text", "content-desc")
                    or not isinstance(step.get("check_value"), str) or not step["check_value"]):
                raise ValueError(f"第 {number} 步的元素文案校验无效。")
        if "credential_ref" in step:
            ref = step["credential_ref"]
            suffix = HUANGE_LOGIN_FIELDS.get(ref) if isinstance(ref, str) else None
            if (action != "send_keys" or not suffix or step.get("find_type") != "id"
                    or step.get("element_info") != f"com.subto.osqui:id/{suffix}" or "send_content" in step):
                raise ValueError(f"第 {number} 步的测试账号引用无效。")
            required = ("find_type", "element_info")
        missing = [key for key in ("path", *required) if step.get(key) is None or step[key] == ""]
        if missing:
            raise ValueError(f"第 {number} 步缺少字段 " + "、".join(missing) + "。")
        if "times" in OPERATION_KEYS[action] and (type(step["times"]) is not int or step["times"] < 1):
            raise ValueError(f"第 {number} 步的 times 须为正整数。")
        if "find_type" in OPERATION_KEYS[action] and action not in ("swipe_px", "swipe_pt"):
            locator = step["find_type"]
            allowed = CHECK_LOCATORS if action == "check" else LOCATORS
            if not isinstance(locator, str) or locator not in allowed:
                raise ValueError(f"第 {number} 步的 find_type 不支持该动作。")
            if locator in ("ids", "class_name") and (type(step.get("index")) is not int or step["index"] < 0):
                raise ValueError(f"第 {number} 步须填写从 0 开始的 index。")


def write_yaml(title, text, metadata, original=None):
    import yaml
    if not isinstance(text, str) or not 0 < len(text) <= 60_000:
        raise ValueError("请填写 60,000 字以内的 YAML 步骤。")
    content = read_yaml(text)
    validate_yaml_steps(content.get("testcase"))
    folder = project_path(YAML_DIR)
    folder.mkdir(parents=True, exist_ok=True)
    file_id = uuid4().hex[:12]
    slug = re.sub(r"[^\w-]+", "-", title).strip("-_")[:45] or "case"
    target = project_path(original["source"]) if original else folder / f"{slug}-{file_id}.yaml"
    info = content.get("testinfo")
    if not isinstance(info, list) or not info or not isinstance(info[0], dict):
        info = [{"id": target.stem}]
    content.update({"testinfo": info, "workbench": metadata})
    info[0]["title"] = title
    return write_yaml_source(target, yaml.safe_dump(content, allow_unicode=True, sort_keys=False))


def write_yaml_source(target, source):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="", dir=target.parent, suffix=".tmp", delete=False) as output:
        staged = Path(output.name)
        output.write(source)
    try:
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)
    return yaml_case(target)


def archive_cases(project, result):
    if not result["workbook"]:
        return result
    prefix = result["cases"][0]["id"].rsplit("-", 1)[0]
    time = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    batch_id = f"{time}-{prefix}-{uuid4().hex[:8]}"
    folder = project_path(f"{MANUAL_DIR}/{project['id']}")
    folder.mkdir(parents=True, exist_ok=True)
    workbook = "test-cases.xlsx"
    summary = "test-cases.json"
    metadata = {key: value for key, value in result.items() if key != "workbook"}
    metadata["projectId"] = project["id"]
    with tempfile.TemporaryDirectory(prefix=".pending-", dir=folder) as temporary:
        staged = Path(temporary) / batch_id
        staged.mkdir()
        (staged / workbook).write_bytes(base64.b64decode(result["workbook"]))
        (staged / summary).write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")
        staged.rename(folder / batch_id)
    return {**metadata, "archive": archive_entry(project["id"], batch_id, title=metadata.get("title"))}


def archive_entry(project_id, batch_id, *, title=None):
    path = f"{MANUAL_DIR}/{project_id}/{batch_id}"
    if title is None:
        try:
            document = json.loads(project_path(f"{path}/test-cases.json").read_text(encoding="utf-8"))
            title = document.get("title")
        except (OSError, ValueError, AttributeError):
            title = None
    try:
        created = datetime.strptime(batch_id[:15], "%Y%m%d-%H%M%S").replace(tzinfo=timezone.utc).isoformat()
    except ValueError:
        created = None
    return {"id": batch_id, "path": f"KM_PytestAuto/{path}", "title": title or "", "created": created,
            "excel": f"/api/requirements/files/{project_id}/{batch_id}/test-cases.xlsx",
            "json": f"/api/requirements/files/{project_id}/{batch_id}/test-cases.json",
            "delete": f"/api/requirements/archives/{project_id}/{batch_id}",
            "rename": f"/api/requirements/archives/{project_id}/{batch_id}/title",
            "review": f"/api/requirements/review/{project_id}/{batch_id}"}


def list_archives(project_id):
    folder = project_path(f"{MANUAL_DIR}/{project_id}")
    batches = [path.name for path in folder.iterdir() if path.is_dir() and re.fullmatch(ARCHIVE_ID, path.name)
               and within(path, folder) and (path / "test-cases.xlsx").is_file()] if folder.is_dir() else []
    return [archive_entry(project_id, batch_id) for batch_id in sorted(batches, reverse=True)]


def delete_archive(project_id, batch_id):
    root = project_path(MANUAL_DIR).resolve()
    archive = root / project_id / batch_id
    if (archive.resolve() != archive or not archive.is_dir()
            or not (archive / "test-cases.xlsx").is_file()):
        return False
    # Move the whole batch out of the live archive before removing its files.
    deleted = archive.with_name(f".deleted-{uuid4().hex}")
    archive.rename(deleted)
    try:
        shutil.rmtree(deleted)
    except OSError:
        logging.exception("Failed to clean up removed requirement archive %s", deleted)
    return True


def review_path(project_id, batch_id):
    return project_path(f"{MANUAL_DIR}/{project_id}/{batch_id}/reviewed.json")


def reviewed_cases():
    yield from manual_cases(include_unreviewed=False)


def manual_cases(include_unreviewed=True):
    folder = project_path(MANUAL_DIR)
    filename = "test-cases.json" if include_unreviewed else "reviewed.json"
    for file in sorted(folder.glob(f"*/*/{filename}"), reverse=True):
        reviewed = file.with_name("reviewed.json")
        path = reviewed if reviewed.is_file() else file
        if not within(path, folder):
            continue
        try:
            review = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        project_id, batch_id = path.parent.parent.name, path.parent.name
        if not (re.fullmatch(r"(?:huange|[a-f0-9]{32})", project_id)
                and re.fullmatch(ARCHIVE_ID, batch_id) and isinstance(review, dict)
                and isinstance(review.get("cases"), list)):
            continue
        version = review.get("version", "") if path == reviewed else ""
        if not isinstance(version, str):
            continue
        for case in review["cases"]:
            if (not isinstance(case, dict) or not {"id", "feature", "coverage", "steps"} <= case.keys()
                    or not isinstance(case["steps"], list) or not case["steps"]):
                continue
            identity = f"{project_id}/{batch_id}/{case['id']}"
            case_id = "manual-" + hashlib.sha256(identity.encode()).hexdigest()[:32]
            yield {"id": case_id, "kind": "case", "engine": "manual", "name": case["feature"],
                   "module": case["coverage"], "version": version, "projectId": project_id,
                   "description": case["id"], "steps": [], "stepCount": len(case["steps"]), "manual": case,
                   "origin": {"projectId": project_id, "archiveId": batch_id, "caseCode": case["id"],
                              "reviewVersion": version, "design": review.get("design", "chained")}}


def write_review(path, document):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, suffix=".tmp", delete=False) as output:
        staged = Path(output.name)
        try:
            json.dump(document, output, ensure_ascii=False, indent=2)
        except BaseException:
            output.close()
            staged.unlink(missing_ok=True)
            raise
    try:
        staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)


def case_revision(case):
    digest = hashlib.sha256()
    source = case.get("source")
    if case.get("engine") == "pytest" and not source:
        source = case.get("target", "testcase/test_All.py").split("::", 1)[0]
    paths = {project_path(source)} if source else set()
    if case.get("engine") == "pytest":
        for folder, suffixes in (("common", ("*.py",)), ("conftest", ("*.py",)), ("data", ("*.yaml", "*.yml"))):
            root = project_path(folder)
            for suffix in suffixes:
                paths.update(path for path in root.rglob(suffix) if within(path, root) and "generated" not in path.relative_to(root).parts)
        paths.add(project_path("pytest.ini"))
    elif case.get("engine") == "yaml":
        paths.update(path for path in project_path("common").glob("*.py") if within(path, PROJECT))
        paths.add(project_path("pytest.ini"))
    if case.get("engine") in ("pytest", "yaml"):
        paths.add(project_path("config/activity.yaml"))
    payload = {key: case.get(key) for key in ("engine", "target", "steps", "version", "origin")}
    digest.update(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8"))
    for path in sorted(paths):
        digest.update(path.relative_to(PROJECT).as_posix().encode("utf-8"))
        try:
            digest.update(hashlib.sha256(path.read_bytes()).digest())
        except FileNotFoundError:
            digest.update(b"missing")
    return digest.hexdigest()
