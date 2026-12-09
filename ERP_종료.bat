@echo off
chcp 65001 >nul
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3000 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)
echo [INFO] HVAC ERP 서버(포트 3000)를 종료했습니다.
pause
