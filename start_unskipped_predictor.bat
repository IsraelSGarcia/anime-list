@echo off
setlocal
cd /d "%~dp0"
set "PYTHONPATH=%~dp0ml-anime"

:: Start Python watched predictor web server completely hidden in the background
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath python -ArgumentList '-m ml_anime.unskipped_predictor.web_server' -WorkingDirectory '%~dp0' -WindowStyle Hidden"

exit
