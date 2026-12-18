@echo off
setlocal DisableDelayedExpansion
set "CONNECTOR_VERSION="
set /p "CONNECTOR_VERSION=" < "%~dp0connector-version.txt"
setlocal EnableDelayedExpansion
title APP LAB Device Connector !CONNECTOR_VERSION!
endlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
set "CONNECTOR_MODE="
if /i "%~1"=="--install-dependencies" set "CONNECTOR_MODE=--install-only"

:find_python
set "CONNECTOR_PYTHON="
if not defined CONNECTOR_MODE if not "%~1"=="" (
    call :check_python "%~1"
    if defined CONNECTOR_PYTHON goto run_path
    echo The supplied Python version is incompatible with this connector.
)

python -B "%~dp0connector_bootstrap.py" --check-python >nul 2>&1
if not errorlevel 1 goto run_python
for %%V in (3.12 3.11 3.10 3) do (
    py -%%V -B "%~dp0connector_bootstrap.py" --check-python >nul 2>&1
    if not errorlevel 1 (
        set "CONNECTOR_PY_VERSION=%%V"
        goto run_py
    )
)
for %%K in ("HKCU\Software\Python\PythonCore" "HKLM\Software\Python\PythonCore" "HKLM\Software\WOW6432Node\Python\PythonCore") do (
    for /f "tokens=1,2,*" %%A in ('reg.exe query "%%~K" /s /v ExecutablePath 2^>nul') do (
        if /i "%%A"=="ExecutablePath" call :check_python "%%C"
        if defined CONNECTOR_PYTHON goto run_path
    )
)
for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python*" "%ProgramFiles%\Python*" "%ProgramFiles(x86)%\Python*") do (
    if exist "%%~fD\python.exe" call :check_python "%%~fD\python.exe"
    if defined CONNECTOR_PYTHON goto run_path
)
echo.
echo No compatible Python was found. The offline connector supports Python 3.10 through 3.12, 64-bit.
echo Install it from https://www.python.org/downloads/windows/
echo Select "Add python.exe to PATH" during installation.
echo.
choice /c RQ /n /m "Press R to check again, or Q to close: "
if errorlevel 2 exit /b 1
if errorlevel 1 goto find_python
exit /b 1

:check_python
if not exist "%~1" exit /b
"%~1" -B "%~dp0connector_bootstrap.py" --check-python >nul 2>&1
if not errorlevel 1 set "CONNECTOR_PYTHON=%~1"
exit /b

:run_py
py -%CONNECTOR_PY_VERSION% -B "%~dp0connector_bootstrap.py" %CONNECTOR_MODE%
goto connector_done

:run_python
python -B "%~dp0connector_bootstrap.py" %CONNECTOR_MODE%
goto connector_done

:run_path
"%CONNECTOR_PYTHON%" -B "%~dp0connector_bootstrap.py" %CONNECTOR_MODE%
goto connector_done

:connector_done
if defined CONNECTOR_MODE exit /b %errorlevel%
if not errorlevel 1 exit /b 0
echo.
choice /c RQ /n /m "Press R to restart the connector, or Q to close: "
if errorlevel 2 exit /b 1
if errorlevel 1 goto find_python
exit /b 1
