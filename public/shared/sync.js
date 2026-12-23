// VR Helm
// Copyright (C) 2026 Christopher Dickinson
// SPDX-License-Identifier: GPL-3.0-or-later
//
// This file is part of VR Helm. VR Helm is free software: you can redistribute it
// and/or modify it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or (at your option)
// any later version. It is distributed in the hope that it will be useful, but
// WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
// FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
// details. You should have received a copy of the licence along with VR Helm (the
// LICENSE file); if not, see <https://www.gnu.org/licenses/>.

import { deepMerge } from './state.js';

export class Sync {
  constructor({ role, name = '', onMessage = () => {}, onOpen = () => {}, onClose = () => {} }) {
    this.role = role;
    this.name = name;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.ws = null;
    this.connected = false;
    this.retry = 400;
    this.pending = null;
    this.flushTimer = null;
    this.outbox = []; 
    this.connect();
  }

  connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      setTimeout(() => this.connect(), 2000);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.retry = 400;
      ws.send(JSON.stringify({ t: 'hello', role: this.role, name: this.name }));
      const now = Date.now();
      for (const item of this.outbox) if (now - item.at < 5000) ws.send(item.data);
      this.outbox = [];
      this.onOpen();
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      const was = this.connected;
      this.connected = false;
      this.ws = null;
      if (was) this.onClose();
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 1.6, 4000);
    };
    ws.onerror = () => {};
  }

  send(msg, keep = false) {
    const data = JSON.stringify(msg);
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(data);
      return true;
    }
    if (keep && this.outbox.length < 50) this.outbox.push({ at: Date.now(), data });
    return false;
  }

  patch(patch) {
    this.pending = deepMerge(this.pending ?? {}, patch);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const p = this.pending;
      this.pending = null;
      if (p) this.send({ t: 'patch', patch: p }, true);
    }, 16);
  }

  cmd(cmd, extra = {}) {
    return this.send({ t: 'cmd', cmd, ...extra }, true);
  }
}
