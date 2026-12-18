# -*-coding: utf-8 -*-
# @Time    : 2023/11/16 17:04
# @Author  : zhenhai
# @File    : GetDriver.py
# @Software: PyCharm

from appium import webdriver
from contextlib import suppress
import os
import sys
import time
from pathlib import Path

# 让脚本直接运行时也能找到 common 包（sys.path[0] 会变成 common/，需要补上项目根目录）
_PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from common.ReadFile import *
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.support.ui import WebDriverWait
from common.logs import log
from appium.options.common import AppiumOptions


log = log()


class EvidenceRemote(webdriver.Remote):
    def quit(self):
        screenshot = os.environ.get("WORKBENCH_APPIUM_EVIDENCE")
        package = os.environ.get("WORKBENCH_APP_PACKAGE")
        try:
            if screenshot and package and self.session_id and self.current_package == package:
                image = self.get_screenshot_as_png()
                if image.startswith(b"\x89PNG\r\n\x1a\n") and self.current_package == package:
                    path = Path(screenshot)
                    staged = path.with_suffix(".tmp")
                    try:
                        staged.write_bytes(image)
                        staged.replace(path)
                    finally:
                        staged.unlink(missing_ok=True)
        except (WebDriverException, OSError) as error:
            log.warn("未能在关闭会话前保存 App 截图：" + type(error).__name__)
        finally:
            super().quit()


def ensure_app_foreground(driver, package):
    foreground = ""
    foreground_since = None

    def app_is_foreground(session):
        nonlocal foreground, foreground_since
        foreground = session.current_package
        if foreground != package:
            foreground_since = None
            return False
        now = time.monotonic()
        if foreground_since is None:
            foreground_since = now
        return now - foreground_since >= 1.5

    try:
        foreground = driver.current_package
        if foreground != package:
            log.info(f"当前前台为 {foreground}，正在打开测试 App（{package}）。")
            driver.activate_app(package)
        WebDriverWait(driver, 12).until(app_is_foreground)
    except WebDriverException as error:
        raise WebDriverException(
            f"测试 App（{package}）未能稳定进入前台。当前前台：{foreground or '未知'}。"
        ) from error
    log.info(f"已确认测试 App 在前台：{package}。")


def yaml_profile_data(address):
    """
    根据 yaml 配置创建并启动 Appium `Remote` WebDriver。

    Args:
        address: yaml 配置文件路径（用于读取平台信息、设备信息以及 App 启动信息）

    Returns:
        Appium WebDriver: 驱动实例；如果创建失败则返回 `None`（同时会写入日志）。
    """
    driver = None
    try:
        data = ReadFile(address).data
        serial = os.environ.get("WORKBENCH_ANDROID_SERIAL")
        platform = data['platformName']
        driver_caps = {
                'platformName': platform,
                'deviceName': serial or data['deviceName'],
                'appPackage': data['appPackage'],
                'appActivity': data['appActivity'],
                'noReset': data['noReset'],
                'unicodeKeyboard': data['unicodeKeyboard'],
                'resetKeyboard': data['resetKeyboard'],
                'ensureWebviewsHavePages': data['ensureWebviewsHavePages'],
                'newCommandTimeout':data['newCommandTimeout']
            }
        if serial:
            driver_caps['udid'] = serial
        else:
            driver_caps['platformVersion'] = str(data['platformVersion'])
        automation = str(data.get('automationName') or '').strip()
        if automation or platform.lower() == 'android':
            driver_caps['automationName'] = automation or 'UiAutomator2'
        options = AppiumOptions()
        options.load_capabilities(driver_caps)
        for variable, capability in (("WORKBENCH_APP_PACKAGE", "appPackage"),
                                     ("WORKBENCH_APP_ACTIVITY", "appActivity")):
            if value := os.environ.get(variable):
                options.set_capability(f"appium:{capability}", value)
        endpoint = os.environ.get("WORKBENCH_APPIUM_URL") or f"http://{data['ip']}:{data['port']}/wd/hub"
        remote = EvidenceRemote if os.environ.get("WORKBENCH_APPIUM_EVIDENCE") else webdriver.Remote
        driver = remote(endpoint, options=options)
        if session_file := os.environ.get("WORKBENCH_APPIUM_SESSION"):
            with open(session_file, "w", encoding="utf-8") as stream:
                stream.write(driver.session_id)
        # 关闭压缩布局层级，否则自绘/Compose 页面在 page_source 中只剩极少节点，无法定位
        try:
            driver.update_settings({'compressedLayoutHierarchy': False, 'waitForIdleTimeout': 0})
        except Exception:
            log.warn('设置 compressedLayoutHierarchy 失败，继续使用默认设置')
        if serial and platform.lower() == 'android':
            ensure_app_foreground(driver, os.environ.get("WORKBENCH_APP_PACKAGE") or data['appPackage'])
        print(driver)
        log.info('获取driver并启动成功')
        return driver
    except (WebDriverException, OSError) as error:
        if driver is not None:
            with suppress(WebDriverException, OSError):
                driver.quit()
        log.warn('获取driver失败：%s' % error)
        raise

# if __name__ == "__main__":
#     yaml_profile_data("../config/activity.yaml")
