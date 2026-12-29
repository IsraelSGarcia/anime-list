@echo off
setlocal
cd /d "%~dp0"
set "PYTHONPATH=%~dp0ml-anime"

:: Start Python recommender web server completely hidden in the background
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath python -ArgumentList '-m ml_anime.web_server' -WorkingDirectory '%~dp0' -WindowStyle Hidden"

exit
