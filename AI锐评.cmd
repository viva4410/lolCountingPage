@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==========================================
echo   LoL Flex Queue - AI Review (GLM)
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js first.
  pause
  exit /b 1
)

if not exist "data.js" (
  echo [ERROR] data.js not found. Run the fetch cmd first.
  pause
  exit /b 1
)

echo Generating AI review from local data...
echo.
node re-review.mjs
if errorlevel 1 (
  echo.
  echo [FAILED] AI review failed. Check glm.json and network.
  pause
  exit /b 1
)

echo.
echo Publishing updated data to cloud...
echo.
node fetch.mjs --publish-only

echo.
echo Done. Refresh the online page to see the new review:
echo https://swzwaschampion.traesite.cn
echo.
pause
