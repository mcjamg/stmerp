@echo off
chcp 65001 >nul
title HVAC ERP 외부 공개 주소 끄기 (Tailscale Funnel)
echo ================================================================
echo   시스템에어컨 ERP — 외부 공개 주소 끄기 (Tailscale Funnel)
echo ================================================================
where tailscale >nul 2>&1
if errorlevel 1 (
  echo [안내] Tailscale이 설치되어 있지 않습니다.
  pause
  exit /b 1
)
tailscale funnel --https=443 off
echo.
echo [완료] 외부 공개(Funnel)가 꺼졌습니다.
echo (같은 Tailscale 계정 기기에서는 여전히 100.x.x.x:3000 으로 접속 가능합니다.)
pause
