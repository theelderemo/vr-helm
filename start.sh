#!/bin/sh
# VR Helm
# Copyright (C) 2026 Christopher Dickinson
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This file is part of VR Helm. VR Helm is free software: you can redistribute it
# and/or modify it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or (at your option)
# any later version. It is distributed in the hope that it will be useful, but
# WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
# FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
# details. You should have received a copy of the licence along with VR Helm (the
# LICENSE file); if not, see <https://www.gnu.org/licenses/>.

cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required. Install the LTS version from https://nodejs.org and run this again."
  exit 1
fi
[ -d node_modules/ws ] || npm install --omit=dev || exit 1
exec node server.js "$@"
