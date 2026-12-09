@echo off
chcp 65001 >nul
title HVAC ERP 외부 공개 주소 켜기 (Tailscale Funnel)
echo ================================================================
echo   시스템에어컨 ERP — 사무실 PC 무료 외부 접속 켜기 (Tailscale Funnel)
echo ================================================================
echo.
where tailscale >nul 2>&1
if errorlevel 1 (
  echo [안내] Tailscale이 아직 설치되어 있지 않습니다.
  echo 아래 주소에서 Windows용 Tailscale을 먼저 설치하고 로그인해 주세요:
  echo   https://tailscale.com/download/windows
  echo.
  pause
  exit /b 1
)
echo [1/2] Tailscale 외부 공개(HTTPS -^> 내 PC 3000번 포트) 설정 중...
tailscale funnel --bg 3000
if errorlevel 1 (
  echo.
  echo [안내] 처음 실행 시 관리자 권한 또는 Tailscale 웹에서 HTTPS/Funnel 허용이 필요합니다.
  echo 1. 이 파일을 [우클릭 - 관리자 권한으로 실행] 해보세요.
  echo 2. 화면에 https://login.tailscale.com/... 링크가 떴다면 브라우저에서 열어 [Enable] 클릭 후 다시 실행하세요.
  echo.
  pause
  exit /b 1
)
echo.
echo [2/2] 설정 완료! 아래에 표시된 https://...ts.net 주소가 내 사무실 PC 고정 웹 주소입니다:
echo ----------------------------------------------------------------
tailscale funnel status
echo ----------------------------------------------------------------
echo.
echo * 이 주소를 복사해서 Render 환경변수 ERP_REDIRECT_URL 에 넣으면
echo   기존 Render 웹 주소로 들어오는 사람도 자동으로 내 사무실 PC로 연결됩니다!
echo * ERP 서버(ERP_실행.bat)도 함께 켜져 있어야 접속됩니다.
echo.
pause
