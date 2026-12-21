@echo off
title Letterally
cd /d "%~dp0"

if not exist node.exe (
  echo Please unzip the whole folder first: right-click the zip and choose "Extract All".
  pause
  exit /b
)
if exist .env goto run

setlocal EnableDelayedExpansion
:ask
set "name="
set /p "name=Type your TikTok username and press Enter: "
if not defined name goto ask
set "name=!name:@=!"
if not defined name goto ask
set "name=!name: =!"
if not defined name goto ask
>.env echo TIKTOK_USERNAME=!name!
endlocal

:run
echo.
echo  Letterally is starting. Keep this window open while you stream.
echo  The game is at http://localhost:3000
echo  To change the TikTok username, delete the file named .env and start again.
echo.
.\node.exe server.js
echo.
echo Letterally has stopped. The message above should say why.
pause
