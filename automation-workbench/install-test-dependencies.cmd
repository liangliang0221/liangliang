@echo off
setlocal
call "%~dp0connect-device.cmd" --install-dependencies
if errorlevel 1 (
    echo Test dependency installation failed. See the error above.
) else (
    echo Test dependencies installed. Reopen the device connector to run tests.
)
pause
