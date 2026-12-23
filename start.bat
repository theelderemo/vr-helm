@echo off
rem VR Helm
rem Copyright (C) 2026 Christopher Dickinson
rem SPDX-License-Identifier: GPL-3.0-or-later
rem
rem This file is part of VR Helm. VR Helm is free software: you can redistribute it
rem and/or modify it under the terms of the GNU General Public License as published by
rem the Free Software Foundation, either version 3 of the License, or (at your option)
rem any later version. It is distributed in the hope that it will be useful, but
rem WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
rem FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
rem details. You should have received a copy of the licence along with VR Helm (the
rem LICENSE file); if not, see https://www.gnu.org/licenses/.

setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist node_modules\ws (
  echo Installing dependencies...
  call npm install --omit=dev
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
node server.js %*
pause
