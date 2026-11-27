@echo off
setlocal
if not defined VIDEO_EDITOR_FFMPEG_DIR (
    where ffmpeg >nul 2>nul
    if errorlevel 1 if exist "%USERPROFILE%\anaconda3\envs\whisperX\ffmpeg.exe" if exist "%USERPROFILE%\anaconda3\envs\whisperX\ffprobe.exe" set "VIDEO_EDITOR_FFMPEG_DIR=%USERPROFILE%\anaconda3\envs\whisperX"
)
where python >nul 2>nul
if errorlevel 1 (
    py -3 -B "%~dp0src\web_editor.py" %*
) else (
    python -B "%~dp0src\web_editor.py" %*
)
set "status=%errorlevel%"
if not "%status%"=="0" pause
exit /b %status%
