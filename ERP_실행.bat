@echo off
chcp 65001 >nul
title HVAC ERP Server [웹배포판 · 사용기간 무제한 · 1개 사업자 전용]
pushd "%~dp0app"
if errorlevel 1 (
  echo [ERROR] app 폴더를 찾을 수 없습니다.
  pause
  exit /b 1
)
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3000 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)
echo ========================================================
echo   시스템에어컨 ERP [웹배포판 · 사용기간 무제한 · 1개 사업자]
echo   접속 주소: http://localhost:3000
echo   종료하려면 이 창을 닫거나 ERP_종료.bat을 실행하세요.
echo ========================================================
node server\index.mjs --open
echo.
echo [INFO] 서버가 종료되었습니다.
pause
popd
