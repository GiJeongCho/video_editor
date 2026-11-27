@echo off
where python >nul 2>nul
if errorlevel 1 (
    py -3 "%~dp0src\video_editor.py" %*
) else (
    python "%~dp0src\video_editor.py" %*
)
exit /b %errorlevel%
