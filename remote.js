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

// Remote sources for VR Helm: pasted links and Real-Debrid.
//  · openUpstream — one HTTP(S) request that follows redirects; used to probe a link and to proxy it
//  · probeLink    — is this link a video file that can be streamed as it is?
//  · RealDebrid   — the few REST calls that turn a file-host link or a magnet into a direct link

import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

export const VIDEO_TYPES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
]);

// An error whose message is written for the person at the control panel.
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.user = true;
    this.status = status;
  }
}

const UA = 'VRHelm/1.0';

export const isVideoName = (name) => VIDEO_TYPES.has(path.extname(String(name)).toLowerCase());
export const isSample = (name) => /(^|[^a-z])sample([^a-z]|$)/i.test(String(name));

export function cleanName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\\/]+/g, ' ')
    .trim()
    .slice(0, 200);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// Resolves with { res, url } once the final (non-redirect) response headers are in.
// The caller owns `res`: pipe it or destroy it.
export function openUpstream(url, { method = 'GET', headers = {}, timeout = 20000, redirects = 6, retry = true } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new UserError('That is not a valid link'));
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new UserError('Only http:// and https:// links can be opened'));
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method,
      headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity', ...headers },
    });
    req.setTimeout(timeout, () => req.destroy(new UserError(`${u.hostname} did not answer in time`, 504)));
    req.on('error', (e) => {
      // A kept-alive socket the other side had already closed: try once more on a fresh one.
      if (!settled && retry && req.reusedSocket && e.code === 'ECONNRESET') {
        return done(resolve, openUpstream(url, { method, headers, timeout, redirects, retry: false }));
      }
      done(reject, e.user ? e : new UserError(`Could not reach ${u.hostname}`, 502));
    });
    req.on('response', (res) => {
      req.setTimeout(0); // a paused video keeps the connection open without reading
      res.on('error', () => {});
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
        res.destroy();
        if (redirects <= 0) return done(reject, new UserError('The link redirects too many times'));
        let next;
        try {
          next = new URL(loc, u).href;
        } catch {
          return done(reject, new UserError('The link redirects to an invalid address'));
        }
        return done(resolve, openUpstream(next, { method, headers, timeout, redirects: redirects - 1 }));
      }
      done(resolve, { res, url: u.href });
    });
    req.end();
  });
}

function dispositionName(h) {
  if (!h) return '';
  let m = /filename\*\s*=\s*[\w-]*''([^;]+)/i.exec(h);
  if (m) {
    try {
      return decodeURIComponent(m[1].trim());
    } catch {
      /* fall through to the plain form */
    }
  }
  m = /filename\s*=\s*"([^"]*)"/i.exec(h) || /filename\s*=\s*([^;]+)/i.exec(h);
  return m ? m[1].trim() : '';
}

function nameFromUrl(u) {
  try {
    const base = new URL(u).pathname.split('/').filter(Boolean).pop() ?? '';
    try {
      return decodeURIComponent(base);
    } catch {
      return base;
    }
  } catch {
    return '';
  }
}

// Asks for the first byte only, so the headers describe the whole file without downloading it.
export async function probeLink(url) {
  const { res, url: finalUrl } = await openUpstream(url, { headers: { Range: 'bytes=0-0' } });
  res.destroy();
  const status = res.statusCode;
  const type = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  let size = 0;
  const total = /\/(\d+)\s*$/.exec(res.headers['content-range'] ?? '');
  if (total) size = Number(total[1]);
  else if (status === 200) size = Number(res.headers['content-length']) || 0;
  const fromHeader = cleanName(dispositionName(res.headers['content-disposition']));
  const candidates = [fromHeader, cleanName(nameFromUrl(finalUrl)), cleanName(nameFromUrl(url))].filter(Boolean);
  const name = candidates.find(isVideoName) ?? candidates[0] ?? '';
  return { ok: status === 200 || status === 206, status, type, size, name, seekable: status === 206 };
}

export function looksLikeVideo({ type, name, size }) {
  if (/^video\//.test(type)) return true;
  if (/^text\/|json|xml|javascript|mpegurl/.test(type)) return false;
  if (isVideoName(name)) return true;
  return /octet-stream|force-download|^$/.test(type) && size > 20 * 1048576;
}

// ---------------------------------------------------------------------------
// Magnets
// ---------------------------------------------------------------------------

// A magnet link, or a bare 40-character info hash. Returns null for anything else.
export function toMagnet(text) {
  if (/^magnet:\?/i.test(text)) {
    if (!/xt=urn:bt[im]h:/i.test(text)) throw new UserError('That magnet has no torrent hash in it');
    return text;
  }
  if (/^[a-f0-9]{40}$/i.test(text)) return `magnet:?xt=urn:btih:${text.toLowerCase()}`;
  return null;
}

// The files of a torrent worth asking Real-Debrid for: playable videos, without samples.
export function pickVideoFiles(files) {
  const vids = (Array.isArray(files) ? files : []).filter((f) => isVideoName(f?.path));
  const real = vids.filter((f) => !isSample(f.path));
  return real.length ? real : vids;
}

// ---------------------------------------------------------------------------
// Real-Debrid REST API (https://api.real-debrid.com)
// ---------------------------------------------------------------------------

const RD_ERRORS = {
  5: 'Real-Debrid asks to slow down. Wait a minute and try again.',
  8: 'Real-Debrid rejected the API key. Copy a fresh one from real-debrid.com/apitoken.',
  9: 'Real-Debrid denied this. Is the account premium?',
  14: 'This Real-Debrid account is locked.',
  15: 'This Real-Debrid account is not activated.',
  16: 'Real-Debrid does not support this link.',
  17: 'That file host is in maintenance on Real-Debrid.',
  18: 'Real-Debrid reached its limit for that file host. Try again later.',
  19: 'That file host is temporarily unavailable on Real-Debrid.',
  20: 'That file host needs a premium Real-Debrid account.',
  21: 'Too many active downloads on the Real-Debrid account.',
  22: 'Real-Debrid does not allow this IP address.',
  23: 'The Real-Debrid traffic allowance for that host is used up.',
  24: 'Real-Debrid says the file is unavailable.',
  25: 'Real-Debrid is unavailable right now.',
  29: 'That torrent is too big for Real-Debrid.',
  30: 'Real-Debrid could not read that torrent.',
  33: 'That torrent is already active on the Real-Debrid account.',
  34: 'Too many requests to Real-Debrid. Wait a minute and try again.',
  35: 'Real-Debrid refuses this file (its copyright filter).',
  36: 'The Real-Debrid fair-usage limit has been reached.',
};

export class RealDebrid {
  constructor(getToken, base) {
    this.getToken = getToken;
    this.base = String(base || 'https://api.real-debrid.com/rest/1.0').replace(/\/+$/, '');
  }

  get configured() {
    return !!this.getToken();
  }

  async call(method, p, params = null, token = this.getToken()) {
    if (!token) throw new UserError('Connect Real-Debrid first: 🔗 Open a link → Real-Debrid.');
    let res;
    try {
      res = await fetch(this.base + p, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': UA },
        body: params ? new URLSearchParams(params) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new UserError('Real-Debrid did not answer. Check the internet connection.', 502);
    }
    const text = await res.text().catch(() => '');
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const known = RD_ERRORS[data?.error_code] ?? (res.status === 401 ? RD_ERRORS[8] : null);
      throw new UserError(known ?? `Real-Debrid: ${String(data?.error ?? `HTTP ${res.status}`).replace(/_/g, ' ')}`, 502);
    }
    return data;
  }

  user(token) {
    return this.call('GET', '/user', null, token);
  }

  unrestrict(link) {
    return this.call('POST', '/unrestrict/link', { link });
  }

  addMagnet(magnet) {
    return this.call('POST', '/torrents/addMagnet', { magnet });
  }

  info(id) {
    return this.call('GET', `/torrents/info/${id}`);
  }

  selectFiles(id, files) {
    return this.call('POST', `/torrents/selectFiles/${id}`, { files });
  }

  torrents(limit = 100) {
    return this.call('GET', `/torrents?limit=${limit}`);
  }

  remove(id) {
    return this.call('DELETE', `/torrents/delete/${id}`);
  }
}
