"""Prepare and launch a connector from its bundled Windows wheels."""

import argparse
from pathlib import Path
import subprocess
import sys
import sysconfig
import venv


ROOT = Path(__file__).resolve().parent
WHEELS = ROOT / "wheelhouse"
REQUIREMENTS = ROOT.parent / "KM_PytestAuto" / "requirements.txt"
EXTRAS = ("uiautomator2>=3.7,<4", "psutil>=5.9,<8")


def supported_python():
    return (sys.version_info >= (3, 10) and (not WHEELS.is_dir() or
            (sys.implementation.name == "cpython" and sys.version_info[:2] <= (3, 12)
             and sysconfig.get_platform() == "win-amd64")))


def prepare_python(install_only):
    if not WHEELS.is_dir():
        if install_only:
            subprocess.run([sys.executable, "-m", "pip", "install", "-r", str(REQUIREMENTS), *EXTRAS], check=True)
        return sys.executable

    release = (ROOT / "connector-version.txt").read_text(encoding="ascii").strip()
    version = f"{sys.version_info.major}.{sys.version_info.minor}"
    folder = ROOT / ".runtime" / f"python-{version}-{release}"
    python = folder / "Scripts" / "python.exe"
    ready = folder / ".dependencies-ready"
    if ready.is_file() and python.is_file() and not install_only:
        probe = subprocess.run([str(python), "-I", "-B", "-c",
                                "import pytest, allure_pytest, pytest_rerunfailures, appium, yaml, uiautomator2"],
                               capture_output=True)
        if probe.returncode == 0:
            return str(python)

    ready.unlink(missing_ok=True)
    print("正在准备连接器自带的测试依赖，首次启动可能需要一点时间…", flush=True)
    venv.EnvBuilder(with_pip=True).create(folder)
    subprocess.run([str(python), "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "install",
                    "--no-index", "--only-binary", ":all:", "--find-links", str(WHEELS),
                    "-r", str(REQUIREMENTS), *EXTRAS], check=True)
    ready.touch()
    return str(python)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--install-only", action="store_true")
    mode.add_argument("--check-python", action="store_true")
    args = parser.parse_args()
    if args.check_python:
        return 0 if supported_python() else 1
    if not supported_python():
        parser.error("离线依赖包需要 64 位 Python 3.10、3.11 或 3.12。")
    try:
        python = prepare_python(args.install_only)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"无法准备连接器测试依赖：{error}", file=sys.stderr)
        return 1
    if args.install_only:
        return 0
    return subprocess.call([python, "-B", str(ROOT / "connect_device.py")])


if __name__ == "__main__":
    raise SystemExit(main())
