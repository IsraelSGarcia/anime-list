@echo off
setlocal
cd /d "%~dp0"

:: Start Node.js server completely hidden in the background (no visible terminal window)
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath node -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden"

exit
