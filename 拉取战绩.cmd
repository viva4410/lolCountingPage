@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==========================================
echo   LoL Flex Queue - Fetch Latest Matches
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js first.
  pause
  exit /b 1
)

echo Fetching data from the game client...
echo.
node fetch.mjs
if errorlevel 1 (
  echo.
  echo [FAILED] Make sure the League client is running and logged in.
  pause
  exit /b 1
)

echo.
echo Data published to cloud. Refresh the online page to see it:
echo https://swzwaschampion.traesite.cn
echo.
echo (AI review is separate now: run the AI review cmd)
echo.
pause
