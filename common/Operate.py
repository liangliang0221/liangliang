# -*-coding: utf-8 -*-
# @Time    : 2023/10/31 16:26
# @Author  : zhenhai
# @File    : Operate.py
# @Software: PyCharm

'''
读取yaml信息并执行
element_info：定位元素信息：八大元素数据+组合定位
find_type：定位元素属性：id、xpath、name（常规匹配文本）、ids（id、classname的序列）
operate_type: 定位元素行为操作：click、click_if_exist（存在则点击，不存在则跳过）、back（返回）、swipe_up（上滑） 、swipe_down（下滑）、sleep(睡眠)、check（校验）等
以上三个为必填项

send_content：send_keys 时用到，用于输入内容
index：ids、classname时用到，用于输入第几序列
times:back、swipe_up等时用到，用于输入次数
'''

import json
import os
from pathlib import Path

from .GetYaml import getyaml
from .BaseOperate import Baseoperate, text_xpath
from .logs import log
# from appium.webdriver.common.touch_action import TouchAction
from selenium.webdriver import ActionChains
from appium.webdriver.common.appiumby import AppiumBy


class Operate:
    """
    用于读取 yaml 数据驱动用例并执行对应的 Appium 操作。

    该类会遍历 yaml 中 `testcase` 列表，根据 `operate_type` 决定执行点击、输入、滑动、校验等动作，
    再依据 `find_type` 选择不同定位方式（id/xpath/name/组合定位等）。
    """
    def __init__(self, path, driver):
        """
        初始化执行器。

        Args:
            path: yaml 用例文件路径（相对 `common/` 或按项目约定传入）
            driver: Appium WebDriver 实例
        """
        self.path = path
        self.driver = driver
        self.yaml = getyaml(self.path)
        self.baseoperate = Baseoperate(driver)

    def _resolve_element(self, i):
        """
        根据 yaml 的 `find_type` / `element_info` /（必要时的）`index` 解析出目标元素。

        Args:
            i: testcase 下标

        Returns:
            WebElement: 一个可直接用于 click/send_keys/clear/TouchAction 的元素
        """
        info = self.yaml.get_elementinfo(i)
        find_type = self.yaml.get_findtype(i)

        if find_type == 'name':
            return self.baseoperate.get_xpath_name(info)
        elif find_type == 'contains_name':
            return self.baseoperate.get_xpath_contains(info)
        elif find_type == 'id':
            return self.baseoperate.get_id(info)
        elif find_type == 'xpath':
            return self.baseoperate.get_xpath(info)
        elif find_type == 'android_uiautomator':
            return self.baseoperate.get_android_uiautomator(info)
        elif find_type == 'ids':
            return self.baseoperate.get_ids(info)[self.yaml.get_index(i)]
        elif find_type == 'class_name':
            return self.baseoperate.get_className(info)[self.yaml.get_index(i)]

        raise ValueError("未知 find_type: %s" % find_type)

    def _resolve_scroll_element(self, find_type, element_info, index):
        """
        element_swipe 场景的元素解析器（同时支持起点/终点）。

        Args:
            find_type: yaml 的 find_type（name/contains_name/id/xpath/android_uiautomator/ids/class_name）
            element_info: yaml 对应的 element_info 或 end_element_info
            index: ids/class_name 的序号（从 yaml 的 index 字段获取）

        Returns:
            WebElement 或者在 index 缺失时返回元素列表（尽量保持兼容）
        """
        if find_type == 'name':
            return self.baseoperate.get_xpath_name(element_info)
        elif find_type == 'contains_name':
            return self.baseoperate.get_xpath_contains(element_info)
        elif find_type == 'id':
            return self.baseoperate.get_id(element_info)
        elif find_type == 'xpath':
            return self.baseoperate.get_xpath(element_info)
        elif find_type == 'android_uiautomator':
            return self.baseoperate.get_android_uiautomator(element_info)
        elif find_type == 'ids':
            elements = self.baseoperate.get_ids(element_info)
            return elements[index] if index is not None else elements
        elif find_type == 'class_name':
            elements = self.baseoperate.get_className(element_info)
            return elements[index] if index is not None else elements
        raise ValueError("未知 find_type: %s" % find_type)

    def _find_if_exist(self, find_type, element_info, index=None):
        """
        轻量判断元素是否存在（不走 blackbox、不截图、不做长等待）。

        Args:
            find_type: yaml 的 find_type
            element_info: yaml 的 element_info
            index: ids/class_name 时的序号

        Returns:
            WebElement: 存在则返回第一个元素
            None: 不存在
        """
        if find_type == 'name':
            by, value = AppiumBy.XPATH, text_xpath(element_info)
        elif find_type == 'contains_name':
            by, value = AppiumBy.XPATH, text_xpath(element_info, contains=True)
        elif find_type == 'id':
            by, value = AppiumBy.ID, element_info
        elif find_type == 'xpath':
            by, value = AppiumBy.XPATH, element_info
        elif find_type == 'android_uiautomator':
            by, value = AppiumBy.ANDROID_UIAUTOMATOR, element_info
        elif find_type in ('ids', 'class_name'):
            by = AppiumBy.ID if find_type == 'ids' else AppiumBy.CLASS_NAME
            elements = self.driver.find_elements(by, element_info)
            if not elements:
                return None
            return elements[index or 0]
        else:
            raise ValueError("未知 find_type: %s" % find_type)

        elements = self.driver.find_elements(by, value)
        return elements[0] if elements else None


    def check_operate_type(self):
        """
        按 yaml 配置执行全部步骤。

        流程：
        1. 遍历 `self.yaml.caselen()` 条 testcase
        2. 根据 `operate_type` 分发执行（click/click_if_exist/long_press/send_keys/clear/back/swipe_*/sleep/keycode/check/element_swipe 等）
        3. 根据 `find_type` 使用 `Baseoperate` 提供的定位封装

        Raises:
            Exception: 当元素无法识别或执行失败时抛出（例如点击/长按/输入/清除等分支）。
        """

        report = os.environ.get("WORKBENCH_STEP_REPORT")
        failure_report = os.environ.get("WORKBENCH_FAILURE_REPORT")
        progress = os.environ.get("WORKBENCH_STEP_PROGRESS")
        stop_file = os.environ.get("WORKBENCH_STOP_FILE")
        document = self.yaml.alldata()
        group = self.yaml.get_title()
        if failure_report:
            from failure_evidence import capture_failure, remember_sensitive_inputs, step_failure

            failure_report = Path(failure_report)
            case_attempt = int(os.environ.get("WORKBENCH_CASE_ATTEMPT", "1"))
            remember_sensitive_inputs(
                str(step.get("send_content", ""))
                for step in document["testcase"]
                if step["operate_type"] == "send_keys" and (
                    step.get("credential_ref") or any(word in str(step["path"])
                                                      for word in ("密码", "密碼", "手机号", "手機號", "验证码", "驗證碼"))
                )
            )
        try:
            source = Path(self.path).resolve().relative_to(Path(__file__).resolve().parents[1]).as_posix()
        except ValueError:
            source = Path(self.path).name
        for i, step in enumerate(document["testcase"]):
            if stop_file and Path(stop_file).is_file():
                raise InterruptedError("批次停止请求已收到。")
            action = step["operate_type"]
            name = str(step["path"])
            if action == "send_keys" and any(word in name for word in ("密码", "密碼", "手机号", "手機號", "验证码", "驗證碼")):
                content = str(step.get("send_content", ""))
                if content:
                    name = name.replace(content, "••••")
            outcome = {"name": name, "group": group, "source": source, "number": i + 1, "kind": action}
            expected = step.get("expected")
            if expected:
                outcome["expected"] = str(expected)
            elif action == "check":
                outcome["expected"] = name
            if progress:
                Path(progress).write_text(json.dumps(outcome, ensure_ascii=False), encoding="utf-8")
            step_attempt = 1
            try:
                try:
                    completed = self._execute_step(i, action, name, group, step)
                except InterruptedError:
                    raise
                except Exception as error:
                    if stop_file and Path(stop_file).is_file():
                        raise InterruptedError("批次停止请求已收到。") from error
                    if failure_report:
                        capture_failure(failure_report, step_failure(error, outcome, case_attempt, step_attempt),
                                        self._workbench_failure_screenshot)
                    outcome["retries"] = 1
                    log().warn(f"步骤执行失败，重试当前步骤：{name}（{type(error).__name__}）")
                    if progress:
                        Path(progress).write_text(json.dumps(outcome, ensure_ascii=False), encoding="utf-8")
                    step_attempt = 2
                    completed = self._execute_step(i, action, name, group, step)
            except InterruptedError as error:
                outcome.update(status="stopped", actual=str(error))
                raise
            except Exception as error:
                if failure_report:
                    capture_failure(failure_report, step_failure(error, outcome, case_attempt, step_attempt),
                                    self._workbench_failure_screenshot)
                outcome.update(status="failed", actual=str(error) or type(error).__name__)
                raise
            else:
                if completed is False:
                    outcome.update(status="skipped", actual="可选入口未出现，已跳过。")
                else:
                    actual = "已找到可见的目标元素。" if action == "check" else "操作已完成。"
                    outcome.update(status="passed", actual=actual)
            finally:
                if report:
                    with open(report, "a", encoding="utf-8") as stream:
                        stream.write(json.dumps(outcome, ensure_ascii=False) + "\n")

    def _workbench_failure_screenshot(self):
        package = os.environ.get("WORKBENCH_APP_PACKAGE")
        if package and self.driver.current_package == package:
            image = self.driver.get_screenshot_as_png()
            if self.driver.current_package == package:
                return image
        return None

    def _execute_step(self, i, action, path, group, step):
        log_success = '操作：' + path
        log_lose = '执行失败：文件位置：' + str(group) + ',' + log_success

        # 元素点击操作逻辑
        if action == 'click':
            # 隐式等待3s
            self.driver.implicitly_wait(3)
            try:
                log().info(log_success)
                self._resolve_element(i).click()
            except Exception:
                log().error(log_lose)
                raise

        # 元素存在则点击，不存在则跳过该步骤（用于可选入口/引导页）
        elif action == 'click_if_exist':
            self.driver.implicitly_wait(3)
            try:
                element = self._find_if_exist(
                    self.yaml.get_findtype(i), self.yaml.get_elementinfo(i), self.yaml.get_index(i)
                )
            except Exception:
                element = None
            if element is None:
                log().warn('元素不存在，跳过该步骤：' + path)
                return False
            else:
                try:
                    log().info(log_success)
                    element.click()
                except Exception:
                    log().error(log_lose)
                    raise

        # 元素长按操作逻辑
        elif action == 'long_press':
            try:
                log().info(log_success)
                el = self._resolve_element(i)
                ActionChains(self.driver).click_and_hold(el=el, duration=self.yaml.get_backtimes(i)).perform()
            except Exception:
                log().error(log_lose)
                raise

        # 元素输入文本内容逻辑
        elif action == 'send_keys':
            self.driver.implicitly_wait(3)
            try:
                log().info(log_success)
                self._resolve_element(i).send_keys(self.yaml.get_send_content(i))
            except Exception:
                log().error(log_lose)
                raise

        # 元素清除本文内容逻辑
        elif action == 'clear':
            self.driver.implicitly_wait(3)
            try:
                log().info(log_success)
                self._resolve_element(i).clear()
            except Exception:
                log().error(log_lose)
                raise

        # 返回逻辑
        elif action == 'back':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.back()

        # 上滑逻辑
        elif action == 'swipe_up':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.swipe_up()

        # 下滑逻辑
        elif action == 'swipe_down':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.swipe_down()

        # 右滑逻辑
        elif action == 'swipe_right':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.swipe_right()

        # 左滑逻辑
        elif action == 'swipe_left':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.swipe_left()

        # 键盘输入逻辑，可根据键盘键码keyCode表进行输入
        elif action == 'keycode':
            try:
                log().info(log_success)
                self.driver.press_keycode(self.yaml.get_backtimes(i))
            except:
                log().error(log_lose)
                raise Exception("此处为自定义错误(键盘输入)，表明无法识别页面元素，common.operate")

        # 强制睡眠逻辑
        elif action == 'sleep':
            for n in range(self.yaml.get_backtimes(i)):
                self.baseoperate.sleep()

        # 页面校验逻辑
        elif action == 'check':
            self.driver.implicitly_wait(3)
            find_type = self.yaml.get_findtype(i)
            checks = {
                "id": self.baseoperate.find_id,
                "xpath": self.baseoperate.find_xpath,
                "android_uiautomator": self.baseoperate.find_android_uiautomator,
                "name": self.baseoperate.find_xpath_name,
                "contains_name": self.baseoperate.find_xpath_contains,
            }
            if find_type not in checks:
                raise ValueError(f"不支持的校验定位方式：{find_type}")
            if not checks[find_type](self.yaml.get_elementinfo(i)):
                raise AssertionError(f"{path}。实际结果：未找到可见的目标元素。")
            if attribute := step.get("check_attribute"):
                element = self._resolve_element(i)
                observed = element.text if attribute == "text" else element.get_attribute(attribute)
                if observed != step.get("check_value"):
                    raise AssertionError(f"{path}。实际结果：元素文案与预期不一致。")

        # 元素元素之间滑动逻辑
        elif action == 'element_swipe':
            # 元素之间滑动逻辑
            # 隐式等待3s，待处理
            self.driver.implicitly_wait(3)
            try:
                log().info(log_success)

                start_find_type = self.yaml.get_findtype(i)
                end_find_type = self.yaml.get_end_findtype(i)
                index = self.yaml.get_index(i)

                start_el = self._resolve_scroll_element(
                    start_find_type, self.yaml.get_elementinfo(i), index
                )
                end_el = self._resolve_scroll_element(
                    end_find_type, self.yaml.get_end_elementinfo(i), index
                )
                self.driver.scroll(start_el, end_el, duration=500)
            except:
                log().error(log_lose)
                raise Exception("此处为自定义错误（元素之间滑动），表明无法识别页面元素，common.operate")

        # 坐标与坐标之间滑动逻辑
        elif action == 'swipe_px':
            # 坐标之间滑动逻辑
            # 隐式等待3s，待处理
            self.driver.implicitly_wait(3)
            try:
                for n in range(self.yaml.get_backtimes(i)):
                    log().info(log_success)
                    self.baseoperate.swipe_px(self.yaml.get_elementinfo(i),self.yaml.get_findtype(i),self.yaml.get_end_elementinfo(i),self.yaml.get_end_findtype(i))
            except:
                log().error(log_lose)
                raise Exception("此处为自定义错误（坐标之间滑动异常_px），common.operate")

        # 页面百分比之间滑动逻辑
        elif action == 'swipe_pt':
            # 百分比之间滑动逻辑
            # 隐式等待3s，待处理
            self.driver.implicitly_wait(3)
            try:
                for n in range(self.yaml.get_backtimes(i)):
                    log().info(log_success)
                    self.baseoperate.swipe_pt(self.yaml.get_elementinfo(i),self.yaml.get_findtype(i),self.yaml.get_end_elementinfo(i),self.yaml.get_end_findtype(i))
            except:
                log().error(log_lose)
                raise Exception("此处为自定义错误（坐标之间滑动异常_pt），common.operate")
        else:
            raise ValueError(f"不支持的用例操作：{action}")


# if __name__ == "__main__":
#     import GetDriver
#     driver = GetDriver.mydriver()
#     path = "../testyaml/cm/cm-001addcm.yaml"
#
#     cm = Operate(path,driver)
#     cm.check_operate_type()
#     cm.back_home()
