#!/usr/bin/env node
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

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import selfsigned from 'selfsigned';
import {
  DEFAULT_STATE,
  MEDIA_KEYS,
  clone,
  deepMerge,
  sanitize,
  detectFromName,
  describeProjection,
} from './public/shared/state.js';
import { readVideoMeta } from './meta.js';
import { VIDEO_TYPES, UserError, RealDebrid, openUpstream, probeLink, looksLikeVideo, toMagnet, pickVideoFiles, isVideoName, isSample, cleanName } from './remote.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const VERSION = '1.0.0';
const COPYRIGHT = 'Copyright (C) 2026 Christopher Dickinson';
const LEGAL = `This program comes with ABSOLUTELY NO WARRANTY. It is free software, and you are welcome
to redistribute it under the terms of the GNU General Public License, version 3 or (at your
option) any later version. See the LICENSE file.`;

function parseArgs(argv) {
  const o = { dirs: [], port: 8443, httpPort: 8080, httpLan: false, lanControl: false, data: path.join(__dirname, 'data'), open: true, hosts: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`Missing value after ${a}`);
      return argv[++i];
    };
    if (a === '--dir' || a === '-d') o.dirs.push(next());
    else if (a === '--port') o.port = Number(next());
    else if (a === '--http-port') o.httpPort = Number(next());
    else if (a === '--http-lan') o.httpLan = true;
    else if (a === '--lan-control') o.lanControl = true;
    else if (a === '--data') o.data = path.resolve(next());
    else if (a === '--allow-host') o.hosts.push(next().toLowerCase());
    else if (a === '--no-open') o.open = false;
    else if (a === '--help' || a === '-h') {
      console.log(`VR Helm ${VERSION}  ${COPYRIGHT}
${LEGAL}

  node server.js [options] [video folders...]

  --dir <folder>     video folder to share (repeatable; folders can also be added in the control panel)
  --port <n>         HTTPS port the headset connects to           (default 8443)
  --http-port <n>    HTTP port for the control panel on this PC   (default 8080)
  --http-lan         also expose the HTTP port on the network (for the browser-flag method, see README)
  --lan-control      allow the control panel from other devices on the network
  --allow-host <h>   extra host name the server may be addressed by
  --data <folder>    where settings, presets and the certificate are kept
  --no-open          do not open the control panel in the default browser`);
      process.exit(0);
    } else if (a.startsWith('-')) fail(`Unknown option ${a} (try --help)`);
    else o.dirs.push(a);
  }
  if (!Number.isInteger(o.port) || !Number.isInteger(o.httpPort)) fail('Ports must be integers');
  return o;
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
fs.mkdirSync(opts.data, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

const CONFIG_FILE = path.join(opts.data, 'config.json');
const STORE_FILE = path.join(opts.data, 'store.json');
const CERT_FILE = path.join(opts.data, 'cert.json');

const config = Object.assign({ dirs: [], debrid: { token: '' } }, readJson(CONFIG_FILE, {}));
if (!config.debrid || typeof config.debrid.token !== 'string') config.debrid = { token: '' };
for (const d of opts.dirs) {
  const abs = path.resolve(d);
  if (!config.dirs.includes(abs)) config.dirs.push(abs);
}

const store = Object.assign({ media: {}, presets: {}, global: {}, links: {} }, readJson(STORE_FILE, {}));
if (!store.links || typeof store.links !== 'object') store.links = {};

function saveConfig() {
  writeJson(CONFIG_FILE, config);
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {
    /* best effort */
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 1500);
}

function saveNow() {
  rememberCurrent();
  store.global = {
    render: clone(state.render),
    playback: { volume: state.playback.volume, muted: state.playback.muted, loop: state.playback.loop, onEnd: state.playback.onEnd },
  };
  const ids = Object.keys(store.media);
  if (ids.length > 3000) {
    ids.sort((a, b) => (store.media[a].at ?? 0) - (store.media[b].at ?? 0));
    for (const id of ids.slice(0, ids.length - 3000)) delete store.media[id];
  }
  try {
    writeJson(STORE_FILE, store);
  } catch (e) {
    console.error('Could not save settings:', e.message);
  }
}

const state = clone(DEFAULT_STATE);
deepMerge(state, sanitize({ render: store.global?.render, playback: store.global?.playback }, DEFAULT_STATE));
state.playback.paused = true;
let pos = 0;
let dur = 0;

function rememberCurrent() {
  if (!state.media) return;
  const settings = {};
  for (const k of MEDIA_KEYS) settings[k] = clone(state[k]);
  store.media[state.media.id] = { name: state.media.name, settings, pos, dur, at: Date.now() };
}

const SKIP_DIRS = new Set(['node_modules', '$recycle.bin', 'system volume information']);

let library = { items: [], byId: new Map(), scannedAt: 0 };
let scanning = null;

const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function detectFor(name, meta) {
  const det = detectFromName(name);
  if (meta) det.projection = { ...meta, ...det.projection };
  return det;
}

const metaCache = new Map(); 
async function videoMeta(file, st) {
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (!metaCache.has(key)) metaCache.set(key, await readVideoMeta(file));
  return metaCache.get(key);
}

function tagsFor(name, meta = null) {
  const det = detectFor(name, meta);
  return (det.projection ? describeProjection({ type: 'flat', fov: 90, stereo: 'auto', ...det.projection }) : '') + (det.pass?.key === 'alpha' ? ' α' : '');
}

async function walk(root, dir, depth, out) {
  if (depth > 8 || out.length >= 20000) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => natural.compare(a.name, b.name));
  const subdirs = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    let isDir = e.isDirectory();
    let isFile = e.isFile();
    if (e.isSymbolicLink()) {
      try {
        const st = await fsp.stat(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      if (!SKIP_DIRS.has(e.name.toLowerCase())) subdirs.push(full);
    } else if (isFile && VIDEO_TYPES.has(path.extname(e.name).toLowerCase())) {
      let st;
      try {
        st = await fsp.stat(full);
      } catch {
        continue;
      }
      const rel = path.relative(root, dir);
      const base = path.basename(root) || root;
      const folder = rel ? `${base}/${rel.split(path.sep).join('/')}` : base;
      const meta = detectFromName(e.name).projection?.type ? null : await videoMeta(full, st);
      out.push({
        id: crypto.createHash('sha1').update(full).digest('hex').slice(0, 20),
        name: e.name,
        folder,
        path: full,
        size: st.size,
        mtime: st.mtimeMs,
        meta,
        tags: tagsFor(e.name, meta),
      });
    }
  }
  for (const sd of subdirs) await walk(root, sd, depth + 1, out);
}

function scanLibrary() {
  if (!scanning) {
    const run = (async () => {
      const items = [];
      for (const root of config.dirs) await walk(root, root, 0, items);
      library = { items, byId: new Map(items.map((it) => [it.id, it])), scannedAt: Date.now() };
      return library;
    })();
    scanning = run;
    const clear = () => {
      if (scanning === run) scanning = null;
    };
    run.then(clear, clear);
  }
  return scanning;
}

async function rescanLibrary() {
  while (scanning) await scanning.catch(() => {});
  return scanLibrary();
}

function publicLibrary() {
  return {
    dirs: config.dirs,
    scannedAt: library.scannedAt,
    items: library.items.map(({ path: _p, meta: _m, ...rest }) => ({ ...rest, seen: !!store.media[rest.id] })),
    links: linkItems().map(publicLink),
  };
}

const rd = new RealDebrid(() => config.debrid.token || process.env.REALDEBRID_API_TOKEN || '', process.env.VRHELM_RD_API);
const LINKS_FOLDER = 'Links';
const RESOLVE_TTL = 2 * 3600e3;
const resolved = new Map(); 
const resolving = new Map();
const resolveFailed = new Map(); 
const addedTorrents = new Set(); 
const NO_VIDEO = 'There is no video file this player can open in there (.mp4 .m4v .mov .webm .mkv).';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function linkId(key) {
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 20);
}

function linkById(id) {
  return Object.hasOwn(store.links, id) ? store.links[id] : null;
}

function findItem(id) {
  return library.byId.get(id) ?? linkById(id);
}

function linkItems() {
  return Object.values(store.links).sort((a, b) => {
    if (a.folder !== b.folder) {
      if (a.folder === LINKS_FOLDER) return -1;
      if (b.folder === LINKS_FOLDER) return 1;
      return natural.compare(a.folder, b.folder);
    }
    return a.folder === LINKS_FOLDER ? b.added - a.added : natural.compare(a.name, b.name);
  });
}

function publicLink(it) {
  let host = 'Real-Debrid';
  if (it.kind !== 'rd') {
    try {
      host = new URL(it.source).hostname;
    } catch {
      host = 'link';
    }
  }
  return { id: it.id, name: it.name, folder: it.folder, size: it.size, kind: it.kind, host, tags: tagsFor(it.name), seen: !!store.media[it.id] };
}

function addLink(entry) {
  store.links[entry.id] = { ...entry, added: Date.now() };
  resolveFailed.delete(entry.id);
  const ids = Object.keys(store.links);
  if (ids.length > 500) {
    ids.sort((a, b) => store.links[a].added - store.links[b].added);
    for (const id of ids.slice(0, ids.length - 500)) delete store.links[id];
  }
  scheduleSave();
  return store.links[entry.id];
}

function removeLinks(ids) {
  for (const id of ids) {
    if (!linkById(id)) continue;
    if (state.media?.id === id) unloadMedia();
    delete store.links[id];
    resolved.delete(id);
    resolveFailed.delete(id);
  }
  scheduleSave();
}

function finishOpen(items) {
  const playing = items.length === 1 && loadMedia(items[0].id) ? items[0].id : null;
  return { items: items.map(publicLink), playing, library: publicLibrary() };
}

async function openUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new UserError('Paste a link first');
  if (text.length > 6000) throw new UserError('That link is too long');

  const magnet = toMagnet(text);
  if (magnet) {
    const t = await rd.addMagnet(magnet);
    if (!t?.id) throw new UserError('Real-Debrid did not accept the magnet', 502);
    addedTorrents.add(String(t.id));
    return followTorrent(String(t.id), 10000);
  }
  if (!/^https?:\/\//i.test(text)) throw new UserError('That does not look like a link. Paste an http(s) link or a magnet.');

  let probe = null;
  if (!/^https?:\/\/(www\.)?real-debrid\.com\/d\//i.test(text)) {
    try {
      probe = await probeLink(text);
    } catch (e) {
      if (!rd.configured) throw e;
    }
  }
  if (probe?.ok && looksLikeVideo(probe)) {
    let name = probe.name;
    if (!name) {
      try {
        name = new URL(text).hostname;
      } catch {
        name = 'Link';
      }
    }
    return finishOpen([addLink({ id: linkId(`url:${text}`), kind: 'direct', source: text, name, size: probe.size, folder: LINKS_FOLDER })]);
  }
  if (probe && /mpegurl|dash\+xml/.test(probe.type)) throw new UserError('That is an HLS / DASH playlist, which is not supported. Paste a link to the video file itself.');

  if (!rd.configured) {
    if (probe && !probe.ok) throw new UserError(`That link answered with HTTP ${probe.status}.`);
    throw new UserError('That link is a web page, not a video file. Connect Real-Debrid below to open file-host links and magnets.');
  }
  const r = await rd.unrestrict(text);
  if (!r?.download) throw new UserError('Real-Debrid returned no download link', 502);
  const name = cleanName(r.filename) || 'Real-Debrid file';
  if (!isVideoName(name) && !/^video\//.test(String(r.mimeType ?? ''))) throw new UserError(`Real-Debrid resolved that to “${name}”, which is not a video file.`);
  const item = addLink({ id: linkId(`rd:${text}`), kind: 'rd', source: text, name, size: Number(r.filesize) || 0, folder: LINKS_FOLDER });
  resolved.set(item.id, { url: r.download, at: Date.now() });
  return finishOpen([item]);
}

const TORRENT_WAIT = {
  magnet_conversion: 'Reading the magnet',
  waiting_files_selection: 'Choosing the files',
  queued: 'Queued on Real-Debrid',
  downloading: 'Real-Debrid is downloading it',
  compressing: 'Real-Debrid is packing it',
  uploading: 'Real-Debrid is finishing it',
};
const TORRENT_FAIL = {
  magnet_error: 'Real-Debrid could not read that magnet.',
  error: 'Real-Debrid failed to download that torrent.',
  virus: 'Real-Debrid flagged that torrent as a virus.',
  dead: 'That torrent has no seeders.',
};

async function dropTorrent(id) {
  if (!addedTorrents.delete(id)) return; 
  await rd.remove(id).catch(() => {});
}

async function followTorrent(id, budget) {
  const until = Date.now() + budget;
  for (;;) {
    let info = await rd.info(id);
    if (info?.status === 'waiting_files_selection') {
      const pick = pickVideoFiles(info.files);
      if (!pick.length) {
        await dropTorrent(id);
        throw new UserError(NO_VIDEO);
      }
      await rd.selectFiles(id, pick.map((f) => f.id).join(','));
      info = await rd.info(id);
    }
    const status = String(info?.status ?? '');
    if (status === 'downloaded') {
      addedTorrents.delete(id);
      return finishOpen(await torrentLinks(info));
    }
    if (TORRENT_FAIL[status]) {
      await dropTorrent(id);
      throw new UserError(TORRENT_FAIL[status]);
    }
    if (Date.now() + 1200 > until) {
      return {
        pending: {
          torrent: id,
          name: cleanName(info?.filename),
          text: TORRENT_WAIT[status] ?? (status || 'Waiting for Real-Debrid'),
          progress: Number(info?.progress) || 0,
          speed: Number(info?.speed) || 0,
          seeders: Number.isFinite(info?.seeders) ? info.seeders : null,
        },
      };
    }
    await sleep(1200);
  }
}

async function torrentLinks(info) {
  const links = Array.isArray(info.links) ? info.links.filter((l) => typeof l === 'string') : [];
  const selected = (Array.isArray(info.files) ? info.files : []).filter((f) => f.selected === 1);
  const hash = String(info.hash || info.id).toLowerCase();
  let entries = [];
  if (links.length && links.length === selected.length) {
    entries = selected.map((f, i) => ({ key: `rd:${hash}:${f.id}`, source: links[i], name: cleanName(path.posix.basename(String(f.path))), size: Number(f.bytes) || 0 }));
  } else {
    for (const link of links.slice(0, 20)) {
      const r = await rd.unrestrict(link);
      entries.push({ key: `rd:${link}`, source: link, name: cleanName(r?.filename), size: Number(r?.filesize) || 0, url: r?.download });
    }
  }
  entries = entries.filter((e) => isVideoName(e.name));
  const real = entries.filter((e) => !isSample(e.name));
  if (real.length) entries = real;
  if (!entries.length) throw new UserError(NO_VIDEO);
  const folder = entries.length > 1 ? cleanName(info.filename) || 'Torrent' : LINKS_FOLDER;
  return entries.map((e) => {
    const item = addLink({ id: linkId(e.key), kind: 'rd', source: e.source, name: e.name, size: e.size, folder });
    if (e.url) resolved.set(item.id, { url: e.url, at: Date.now() });
    return item;
  });
}

async function resolveRemote(item, fresh = false) {
  if (item.kind !== 'rd') return item.source;
  const hit = resolved.get(item.id);
  if (!fresh && hit && Date.now() - hit.at < RESOLVE_TTL) return hit.url;
  const bad = resolveFailed.get(item.id);
  if (bad && Date.now() - bad.at < 15000) throw bad.error;
  let p = resolving.get(item.id);
  if (!p) {
    p = rd
      .unrestrict(item.source)
      .then(
        (r) => {
          if (!r?.download) throw new UserError('Real-Debrid returned no download link', 502);
          resolved.set(item.id, { url: r.download, at: Date.now() });
          resolveFailed.delete(item.id);
          return r.download;
        },
        (error) => {
          resolveFailed.set(item.id, { at: Date.now(), error });
          throw error;
        },
      )
      .finally(() => resolving.delete(item.id));
    resolving.set(item.id, p);
  }
  return p;
}

let lastNotice = { msg: '', at: 0 };
function notifyControl(msg) {
  const now = Date.now();
  if (msg === lastNotice.msg && now - lastNotice.at < 8000) return;
  lastNotice = { msg, at: now };
  broadcast({ t: 'error', msg }, { role: 'control' });
}

let rdStatusCache = { at: 0, data: null };
async function debridStatus(force = false) {
  if (!rd.configured) return { configured: false };
  if (!force && rdStatusCache.data && Date.now() - rdStatusCache.at < 60000) return rdStatusCache.data;
  const data = { configured: true, fromEnv: !config.debrid.token };
  try {
    const u = await rd.user();
    data.user = { name: String(u?.username ?? ''), type: String(u?.type ?? ''), expiration: typeof u?.expiration === 'string' ? u.expiration : null };
  } catch (e) {
    data.error = e.user ? e.message : 'Could not reach Real-Debrid';
  }
  rdStatusCache = { at: Date.now(), data };
  return data;
}

let ipCache = { at: 0, list: [] };
function localIPs() {
  if (Date.now() - ipCache.at < 10000) return ipCache.list;
  const list = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) list.push(a.address);
  }
  ipCache = { at: Date.now(), list };
  return list;
}

function isLoopback(req) {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function hostName(h) {
  if (!h) return '';
  h = h.toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const i = h.lastIndexOf(':');
  return i === -1 ? h : h.slice(0, i);
}

function hostAllowed(req) {
  const h = hostName(req.headers.host);
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true;
  if (localIPs().includes(h)) return true;
  const hn = os.hostname().toLowerCase();
  return h === hn || h === `${hn}.local` || opts.hosts.includes(h);
}

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client
  try {
    return new URL(origin).host.toLowerCase() === String(req.headers.host).toLowerCase();
  } catch {
    return false;
  }
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function send(res, code, body, type = 'text/plain; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(buf);
}

function sendJson(res, data, code = 200) {
  send(res, code, JSON.stringify(data), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
}

async function sendStatic(req, res, base, rel) {
  const fp = path.normalize(path.join(base, rel));
  if (!fp.startsWith(base + path.sep)) return send(res, 403, 'Forbidden');
  const type = STATIC_TYPES[path.extname(fp).toLowerCase()];
  if (!type) return send(res, 404, 'Not found');
  let st;
  try {
    st = await fsp.stat(fp);
  } catch {
    return send(res, 404, 'Not found');
  }
  if (!st.isFile()) return send(res, 404, 'Not found');
  const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, ETag: etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function serveMedia(req, res, id) {
  const item = library.byId.get(id);
  if (!item) {
    const link = linkById(id);
    return link ? proxyMedia(req, res, link) : send(res, 404, 'Unknown media');
  }
  let st;
  try {
    st = await fsp.stat(item.path);
  } catch {
    return send(res, 404, 'File is gone');
  }
  const size = st.size;
  const headers = {
    'Content-Type': VIDEO_TYPES.get(path.extname(item.path).toLowerCase()) ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(),
    'Cache-Control': 'private, max-age=0',
  };
  let start = 0;
  let end = size - 1;
  let code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (m && (m[1] !== '' || m[2] !== '') && size > 0) {
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
    }
    if (!(start <= end) || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || size === 0) return res.end();
  const stream = fs.createReadStream(item.path, { start, end, highWaterMark: 1 << 20 });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function proxyMedia(req, res, item) {
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
  let up = null;
  let gone = false;
  res.on('close', () => {
    gone = true;
    up?.res.destroy();
  });
  const giveUp = (e) => {
    const msg = e?.user ? e.message : 'The link could not be opened';
    notifyControl(`${item.name}: ${msg}`);
    if (!gone) send(res, 502, msg);
  };
  for (let attempt = 0; ; attempt++) {
    try {
      up = await openUpstream(await resolveRemote(item, attempt > 0), { method, headers });
    } catch (e) {
      return giveUp(e);
    }
    if (gone) return up.res.destroy();
    const sc = up.res.statusCode;
    if (sc === 200 || sc === 206 || sc === 416) break;
    up.res.destroy();
    up = null;
    if (item.kind === 'rd' && attempt === 0 && sc >= 400) continue;
    return giveUp(new UserError(`the link answered with HTTP ${sc}`));
  }
  const ur = up.res;
  const byName = VIDEO_TYPES.get(path.extname(item.name).toLowerCase());
  const theirs = String(ur.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const out = {
    'Content-Type': byName ?? (/^(video|audio)\//.test(theirs) ? theirs : 'application/octet-stream'),
    'Accept-Ranges': ur.statusCode === 206 ? 'bytes' : (ur.headers['accept-ranges'] ?? 'none'),
    'Cache-Control': 'private, max-age=0',
  };
  for (const h of ['content-length', 'content-range', 'last-modified', 'etag']) if (ur.headers[h]) out[h] = ur.headers[h];
  if (!item.size) {
    const total = /\/(\d+)\s*$/.exec(ur.headers['content-range'] ?? '');
    const size = total ? Number(total[1]) : ur.statusCode === 200 ? Number(ur.headers['content-length']) || 0 : 0;
    if (size) {
      item.size = size;
      scheduleSave();
    }
  }
  res.writeHead(ur.statusCode, out);
  if (method === 'HEAD' || ur.statusCode === 416) {
    ur.destroy();
    return res.end();
  }
  ur.on('error', () => res.destroy());
  ur.pipe(res);
}

async function listFolder(p) {
  const out = { path: '', parent: null, dirs: [], videos: 0, drives: [] };
  if (process.platform === 'win32') {
    for (const L of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      try {
        await fsp.access(`${L}:\\`);
        out.drives.push(`${L}:\\`);
      } catch {
        /* no such drive */
      }
    }
  }
  const dir = path.resolve(p || os.homedir());
  out.path = dir;
  const parent = path.dirname(dir);
  out.parent = parent !== dir ? parent : null;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    out.error = e.code === 'EACCES' || e.code === 'EPERM' ? 'No permission to read this folder' : 'Cannot read this folder';
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    if (e.isDirectory() || e.isSymbolicLink()) {
      if (e.isSymbolicLink()) {
        try {
          if (!(await fsp.stat(path.join(dir, e.name))).isDirectory()) continue;
        } catch {
          continue;
        }
      }
      out.dirs.push({ name: e.name, path: path.join(dir, e.name) });
    } else if (VIDEO_TYPES.has(path.extname(e.name).toLowerCase())) out.videos++;
  }
  out.dirs.sort((a, b) => natural.compare(a.name, b.name));
  return out;
}

function viewerUrls() {
  const urls = localIPs().map((ip) => `https://${ip}:${opts.port}/vr`);
  if (opts.httpLan) urls.push(...localIPs().map((ip) => `http://${ip}:${opts.httpPort}/vr`));
  return urls;
}

async function api(req, res, url, p) {
  try {
    return await apiRoutes(req, res, url, p);
  } catch (e) {
    if (e?.user) return sendJson(res, { error: e.message }, e.status);
    throw e;
  }
}

async function apiRoutes(req, res, url, p) {
  const method = req.method;
  if (method !== 'GET' && !originOk(req)) return sendJson(res, { error: 'Bad origin' }, 403);

  if (p === '/api/info' && method === 'GET') {
    return sendJson(res, {
      name: 'VR Helm',
      version: VERSION,
      viewerUrls: viewerUrls(),
      adbUrl: `http://localhost:${opts.httpPort}/vr`,
      httpPort: opts.httpPort,
      httpsPort: opts.port,
      host: os.hostname(),
    });
  }
  if (p === '/api/library' && method === 'GET') {
    if (url.searchParams.get('rescan') || !library.scannedAt) await scanLibrary();
    return sendJson(res, publicLibrary());
  }
  if (p === '/api/dirs' && method === 'POST') {
    const body = await readBody(req);
    if (typeof body.add === 'string' && body.add.trim()) {
      const abs = path.resolve(body.add.trim());
      let ok = false;
      try {
        ok = (await fsp.stat(abs)).isDirectory();
      } catch {
        /* not there */
      }
      if (!ok) return sendJson(res, { error: 'That folder does not exist' }, 400);
      if (!config.dirs.includes(abs)) config.dirs.push(abs);
    }
    if (typeof body.remove === 'string') config.dirs = config.dirs.filter((d) => d !== body.remove);
    saveConfig();
    await rescanLibrary();
    return sendJson(res, publicLibrary());
  }
  if (p === '/api/fs' && method === 'GET') {
    return sendJson(res, await listFolder(url.searchParams.get('path') ?? ''));
  }
  if (p === '/api/presets') {
    if (method === 'GET') return sendJson(res, { presets: store.presets });
    if (method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim().slice(0, 60);
      if (!name) return sendJson(res, { error: 'Preset needs a name' }, 400);
      const data = {};
      for (const k of MEDIA_KEYS) data[k] = sanitize(body.data?.[k] ?? {}, DEFAULT_STATE[k]);
      store.presets[name] = data;
      scheduleSave();
      return sendJson(res, { presets: store.presets });
    }
    if (method === 'DELETE') {
      delete store.presets[url.searchParams.get('name') ?? ''];
      scheduleSave();
      return sendJson(res, { presets: store.presets });
    }
  }
  if (p === '/api/open' && method === 'POST') {
    const body = await readBody(req);
    if (typeof body.torrent === 'string') {
      if (!/^[A-Za-z0-9]{1,40}$/.test(body.torrent)) throw new UserError('Unknown torrent');
      return sendJson(res, await followTorrent(body.torrent, body.wait ? 8000 : 0));
    }
    return sendJson(res, await openUrl(body.url));
  }
  if (p === '/api/open/cancel' && method === 'POST') {
    const body = await readBody(req);
    if (typeof body.torrent === 'string' && /^[A-Za-z0-9]{1,40}$/.test(body.torrent)) await dropTorrent(body.torrent);
    return sendJson(res, { ok: true });
  }
  if (p === '/api/links' && method === 'POST') {
    const body = await readBody(req);
    if (typeof body.remove === 'string') removeLinks([body.remove]);
    if (typeof body.removeFolder === 'string') removeLinks(linkItems().filter((it) => it.folder === body.removeFolder).map((it) => it.id));
    return sendJson(res, publicLibrary());
  }
  if (p === '/api/debrid') {
    if (method === 'GET') return sendJson(res, await debridStatus());
    if (method === 'POST') {
      const body = await readBody(req);
      const token = String(body.token ?? '').trim();
      if (token) {
        if (token.length > 200 || /\s/.test(token)) throw new UserError('That does not look like an API key');
        await rd.user(token); // refuses a wrong key before it is saved
      }
      config.debrid = { token };
      saveConfig();
      resolveFailed.clear();
      return sendJson(res, await debridStatus(true));
    }
  }
  if (p === '/api/debrid/torrents' && method === 'GET') {
    const list = await rd.torrents(100);
    return sendJson(res, {
      torrents: (Array.isArray(list) ? list : []).map((t) => ({
        id: String(t.id),
        name: cleanName(t.filename),
        bytes: Number(t.bytes) || 0,
        status: String(t.status ?? ''),
        progress: Number(t.progress) || 0,
      })),
    });
  }
  return sendJson(res, { error: 'Not found' }, 404);
}

const CONTROL_DENIED =
  'The control panel only opens on the computer that runs VR Helm.\nOn the headset, open /vr instead.';

async function handle(req, res) {
  try {
    if (!hostAllowed(req)) return send(res, 403, 'Forbidden host');
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST' && req.method !== 'DELETE') return send(res, 405, 'Method not allowed');
    const url = new URL(req.url, 'http://x');
    let p;
    try {
      p = decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, 'Bad request');
    }
    const local = isLoopback(req) || opts.lanControl;

    if (p === '/') {
      res.writeHead(302, { Location: local ? '/control' : '/vr' });
      return res.end();
    }
    if (p.startsWith('/api/')) {
      if (!local) return sendJson(res, { error: 'Local only' }, 403);
      return await api(req, res, url, p);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (p === '/license') {
      try {
        return send(res, 200, await fsp.readFile(path.join(__dirname, 'LICENSE')));
      } catch {
        return send(res, 404, `VR Helm  ${COPYRIGHT}\n${LEGAL}\n\nThe LICENSE file is missing from this copy. The licence text is at https://www.gnu.org/licenses/gpl-3.0.txt`);
      }
    }
    if (p === '/control') {
      if (!local) return send(res, 403, CONTROL_DENIED);
      return await sendStatic(req, res, PUBLIC, 'control.html');
    }
    if (p === '/vr') return await sendStatic(req, res, PUBLIC, 'vr.html');
    if (p.startsWith('/media/')) return await serveMedia(req, res, p.slice(7));
    const rel = p.slice(1);
    if (!local && /^control\./.test(rel)) return send(res, 403, CONTROL_DENIED);
    return await sendStatic(req, res, PUBLIC, rel);
  } catch (e) {
    if (!res.headersSent) send(res, e.message === 'Invalid JSON' || e.message === 'Body too large' ? 400 : 500, e.message || 'Server error');
    else res.destroy();
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
const clients = new Set();
let nextClientId = 1;

function onUpgrade(req, socket, head) {
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://x').pathname;
  } catch {
    /* fall through */
  }
  if (pathname !== '/ws' || !hostAllowed(req) || !originOk(req)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, req));
}

function tx(client, msg) {
  if (client.ws.readyState === 1) client.ws.send(JSON.stringify(msg));
}

function broadcast(msg, { except = null, role = null } = {}) {
  const data = JSON.stringify(msg);
  for (const c of clients) {
    if (c === except || !c.role) continue;
    if (role && c.role !== role) continue;
    if (c.ws.readyState === 1) c.ws.send(data);
  }
}

function viewers() {
  return [...clients].filter((c) => c.role === 'viewer');
}

function primaryViewer() {
  const v = viewers();
  return v.find((c) => c.status?.xr?.presenting) ?? v[0] ?? null;
}

function isClockSource(client) {
  const pv = primaryViewer();
  return pv ? client === pv : client.role === 'control';
}

function sendViewers() {
  const pv = primaryViewer();
  broadcast({ t: 'viewers', list: viewers().map((c) => ({ id: c.id, name: c.name, ip: c.ip, primary: c === pv, status: c.status })) }, { role: 'control' });
}

function patchAll(patch) {
  deepMerge(state, patch);
  broadcast({ t: 'patch', patch });
  scheduleSave();
}

function sendFullState(target = null) {
  const msg = { t: 'state', state, pos };
  if (target) tx(target, msg);
  else broadcast(msg);
}

function loadMedia(id, { autoplay = true } = {}) {
  const item = findItem(id);
  if (!item) return false;
  rememberCurrent();
  const saved = store.media[id];
  const fresh = clone(DEFAULT_STATE);
  for (const k of MEDIA_KEYS) state[k] = fresh[k];
  if (saved?.settings) {
    for (const k of MEDIA_KEYS) deepMerge(state[k], sanitize(saved.settings[k] ?? {}, DEFAULT_STATE[k]));
  } else {
    deepMerge(state, detectFor(item.name, item.meta));
  }
  let start = 0;
  if (saved && saved.pos > 5 && (!saved.dur || saved.pos < saved.dur - 15)) start = saved.pos;
  state.media = { id, name: item.name, url: `/media/${id}`, size: item.size };
  if (item.kind) {
    state.media.via = item.kind; // 'direct' | 'rd'
    resolveRemote(item).catch((e) => notifyControl(`${item.name}: ${e.user ? e.message : 'the link could not be resolved'}`));
  }
  state.playback.paused = !autoplay;
  state.playback.ab = { on: false, a: 0, b: 0 };
  state.playback.seek = { seq: state.playback.seek.seq + 1, time: start };
  pos = start;
  dur = 0;
  sendFullState();
  scheduleSave();
  return true;
}

function unloadMedia() {
  rememberCurrent();
  state.media = null;
  state.playback.paused = true;
  pos = 0;
  dur = 0;
  sendFullState();
  scheduleSave();
}

function step(delta) {
  if (!state.media) return false;
  const cur = findItem(state.media.id);
  if (!cur) return false;
  const siblings = (cur.kind ? linkItems() : library.items).filter((it) => it.folder === cur.folder);
  const next = siblings[siblings.indexOf(cur) + delta];
  return next ? loadMedia(next.id) : false;
}

let lastEnded = 0;
function handleEnded(client) {
  if (!isClockSource(client) || Date.now() - lastEnded < 1500) return;
  lastEnded = Date.now();
  if (state.playback.loop) return;
  if (state.playback.onEnd === 'next' && step(1)) return;
  patchAll({ playback: { paused: true } });
}

function onCommand(msg) {
  switch (msg.cmd) {
    case 'load':
      if (typeof msg.id === 'string') loadMedia(msg.id);
      break;
    case 'unload':
      unloadMedia();
      break;
    case 'next':
      step(1);
      break;
    case 'prev':
      step(-1);
      break;
    case 'seek': {
      if (!state.media || typeof msg.time !== 'number' || !Number.isFinite(msg.time)) break;
      const time = Math.max(0, dur > 0 ? Math.min(msg.time, Math.max(0, dur - 0.05)) : msg.time);
      pos = time;
      patchAll({ playback: { seek: { seq: state.playback.seek.seq + 1, time } } });
      break;
    }
    case 'resetMedia': {
      if (!state.media) break;
      const fresh = clone(DEFAULT_STATE);
      const patch = {};
      for (const k of MEDIA_KEYS) patch[k] = fresh[k];
      deepMerge(patch, detectFor(state.media.name, library.byId.get(state.media.id)?.meta));
      patchAll(patch);
      break;
    }
    case 'preset': {
      const pr = store.presets[msg.name];
      if (!pr) break;
      const patch = {};
      for (const k of MEDIA_KEYS) patch[k] = sanitize(pr[k] ?? {}, DEFAULT_STATE[k]);
      patchAll(patch);
      break;
    }
    default:
      break;
  }
}

function onSocket(ws, req) {
  const client = { ws, id: nextClientId++, role: null, name: '', ip: (req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''), local: isLoopback(req) || opts.lanControl, status: null, alive: true };
  clients.add(client);
  ws.on('pong', () => {
    client.alive = true;
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    clients.delete(client);
    if (client.role === 'viewer') {
      if (state.render.autoPause && !state.playback.paused && viewers().length === 0) patchAll({ playback: { paused: true } });
      sendViewers();
    }
  });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (!client.role) {
      if (msg.t !== 'hello') return;
      if (msg.role === 'control') {
        if (!client.local) {
          tx(client, { t: 'error', msg: 'Control is only allowed from the computer running VR Helm.' });
          return ws.close();
        }
        client.role = 'control';
      } else {
        client.role = 'viewer';
      }
      client.name = String(msg.name ?? '').slice(0, 80);
      tx(client, { t: 'state', state, pos, you: client.id });
      sendViewers();
      return;
    }

    switch (msg.t) {
      case 'patch': {
        if (client.role !== 'control') return;
        const patch = sanitize(msg.patch, DEFAULT_STATE);
        delete patch.media;
        if (patch.playback) delete patch.playback.seek;
        if (!Object.keys(patch).length) return;
        deepMerge(state, patch);
        broadcast({ t: 'patch', patch }, { except: client });
        scheduleSave();
        break;
      }
      case 'cmd':
        if (client.role === 'control') onCommand(msg);
        break;
      case 'status': {
        const s = msg.s;
        if (!s || typeof s !== 'object') return;
        const wasPresenting = !!client.status?.xr?.presenting;
        client.status = s;
        if (isClockSource(client) && state.media && s.mediaId === state.media.id && typeof s.time === 'number' && Number.isFinite(s.time)) {
          pos = s.time;
          if (typeof s.dur === 'number' && Number.isFinite(s.dur)) dur = s.dur;
        }
        if (client.role === 'viewer') {
          broadcast({ t: 'status', id: client.id, s }, { role: 'control' });
          if (wasPresenting !== !!s.xr?.presenting) sendViewers();
        }
        break;
      }
      case 'pose':
        if (client.role === 'viewer' && Array.isArray(msg.q) && msg.q.length === 4) broadcast({ t: 'pose', id: client.id, q: msg.q }, { role: 'control' });
        break;
      case 'event':
        if (msg.e === 'ended') handleEnded(client);
        else if (msg.e === 'left' && client.role === 'viewer') {
          if (state.render.autoPause && !state.playback.paused && client === primaryViewer()) patchAll({ playback: { paused: true } });
        }
        break;
      default:
        break;
    }
  });
}

setInterval(() => {
  for (const c of clients) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    try {
      c.ws.ping();
    } catch {
      /* closing */
    }
  }
}, 15000).unref();

async function loadCert() {
  const saved = readJson(CERT_FILE, null);
  if (saved?.key && saved?.cert && Date.now() - (saved.created ?? 0) < 300 * 864e5) return saved;
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: os.hostname() },
    { type: 7, ip: '127.0.0.1' },
    ...localIPs().map((ip) => ({ type: 7, ip })),
  ];
  const notAfter = new Date();
  notAfter.setFullYear(notAfter.getFullYear() + 1);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'VR Helm (local)' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  const cert = { key: pems.private, cert: pems.cert, created: Date.now() };
  writeJson(CERT_FILE, cert);
  try {
    fs.chmodSync(CERT_FILE, 0o600);
  } catch {
    /* best effort */
  }
  return cert;
}

function listen(server, port, host, label) {
  return new Promise((resolve) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') fail(`Port ${port} is already in use (${label}). Pick another with ${label === 'HTTPS' ? '--port' : '--http-port'}.`);
      fail(`${label} server failed: ${e.message}`);
    });
    server.listen(port, host, resolve);
  });
}

function openBrowser(url) {
  try {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* the URL is printed anyway */
  }
}

async function main() {
  const cert = await loadCert();
  await scanLibrary();

  const httpsServer = https.createServer({ key: cert.key, cert: cert.cert }, handle);
  const httpServer = http.createServer(handle);
  for (const s of [httpsServer, httpServer]) {
    s.on('upgrade', onUpgrade);
    s.keepAliveTimeout = 65000;
  }

  const redirectServer = http.createServer((req, res) => {
    if (!hostAllowed(req)) return send(res, 403, 'Forbidden host');
    res.writeHead(301, { Location: `https://${hostName(req.headers.host)}:${opts.port}${req.url}` });
    res.end();
  });
  const front = net.createServer((socket) => {
    socket.on('error', () => {});
    const onReadable = () => {
      const first = socket.read(1);
      if (first === null) {
        if (!socket.destroyed && socket.readable) socket.once('readable', onReadable);
        return;
      }
      socket.unshift(first);
      (first[0] === 0x16 ? httpsServer : redirectServer).emit('connection', socket);
    };
    socket.once('readable', onReadable);
  });
  await listen(front, opts.port, '0.0.0.0', 'HTTPS');
  await listen(httpServer, opts.httpPort, opts.httpLan ? '0.0.0.0' : '127.0.0.1', 'HTTP');

  const control = `http://localhost:${opts.httpPort}/control`;
  const ips = localIPs();
  console.log(`\nVR Helm ${VERSION}  ${COPYRIGHT}`);
  console.log(LEGAL);
  console.log(`\n  Control panel (this computer):  ${control}`);
  if (ips.length) {
    console.log('  Headset (Meta Quest Browser):');
    for (const ip of ips) console.log(`      https://${ip}:${opts.port}/vr`);
    console.log('      First visit: Advanced → Proceed past the certificate warning, then press Enter VR once.');
  } else {
    console.log('  No network address found — connect this computer to the same Wi-Fi as the headset.');
  }
  console.log(`\n  Video folders: ${config.dirs.length ? config.dirs.join(', ') : '(none yet — add one in the control panel)'}`);
  console.log(`  ${library.items.length} video file(s) found${Object.keys(store.links).length ? `, ${Object.keys(store.links).length} saved link(s)` : ''}. Real-Debrid: ${rd.configured ? 'connected' : 'not connected'}.\n`);
  if (opts.open) openBrowser(control);
}

function shutdown() {
  try {
    saveNow();
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((e) => fail(e.stack || String(e)));
