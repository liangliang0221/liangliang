"""Run a project YAML file with KM_PytestAuto's Appium driver and Operate."""

import os
import sys
from pathlib import Path

import allure

from device import PROJECT
import project_files


sys.path.insert(0, str(PROJECT))


def test_project_yaml():
    from common.GetDriver import yaml_profile_data
    from common.Operate import Operate

    case_path = os.environ["WORKBENCH_CASE_YAML"]
    allure.dynamic.title(os.environ["WORKBENCH_CASE_TITLE"])
    driver = yaml_profile_data("../config/activity.yaml")
    assert driver is not None, "创建 Appium 会话失败"
    try:
        runner = Operate(case_path, driver)
        document = project_files.read_yaml(Path(case_path).read_text(encoding="utf-8-sig"))
        if any("credential_ref" in step for step in document["testcase"]):
            package = os.environ.get("WORKBENCH_APP_PACKAGE", "")
            for step in document["testcase"]:
                if "credential_ref" in step:
                    step["send_content"] = project_files.resolve_huange_credential(
                        step["credential_ref"], step["element_info"], package
                    )
            runner.yaml.getYaml = lambda: document
        runner.check_operate_type()
    finally:
        driver.quit()
