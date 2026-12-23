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

export const DEFAULT_STATE = {
  media: null, 
  playback: {
    paused: true,
    rate: 1,
    volume: 1,
    muted: false,
    loop: false,
    onEnd: 'stop', 
    ab: { on: false, a: 0, b: 0 },
    seek: { seq: 0, time: 0 },
  },
  projection: {
    type: 'flat', 
    fov: 90, 
    stereo: 'auto', 
    swap: false, 
    mono: false, 
    aspect: 'auto', 
    lens: 0, 
  },
  view: {
    yaw: 0, 
    pitch: 0,
    roll: 0,
    zoom: 1,
    x: 0, 
    y: 0,
    z: 0,
    stereoH: 0,
    stereoV: 0,
  },
  image: {
    brightness: 0,
    contrast: 1,
    saturation: 1,
    gamma: 1,
    hue: 0,
    temperature: 0,
    sharpen: 0,
  },
  pass: {
    on: false,
    dim: 0, 
    opacity: 1,
    feather: 0.02,
    window: 0, 
    key: 'none', 
    color: [0, 1, 0],
    similarity: 0.25,
    smoothness: 0.08,
    spill: 0.15,
  },
  render: {
    scale: 1.2, 
    foveation: 0,
    hq: false,
    smooth: 0.06,
    grid: false,
    autoPause: true, 
  },
};

export const MEDIA_KEYS = ['projection', 'view', 'image', 'pass'];

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(target, patch) {
  if (!isObj(patch)) return target;
  for (const k of Object.keys(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const pv = patch[k];
    if (isObj(pv) && isObj(target[k])) deepMerge(target[k], pv);
    else target[k] = isObj(pv) ? clone(pv) : pv;
  }
  return target;
}

export function sanitize(patch, template) {
  if (!isObj(patch) || !isObj(template)) return {};
  const out = {};
  for (const k of Object.keys(patch)) {
    if (!(k in template)) continue;
    const tv = template[k];
    const pv = patch[k];
    if (isObj(tv)) {
      if (isObj(pv)) out[k] = sanitize(pv, tv);
    } else if (Array.isArray(tv)) {
      if (Array.isArray(pv) && pv.length === tv.length && pv.every((n) => typeof n === 'number' && Number.isFinite(n))) out[k] = pv.slice();
    } else if (typeof tv === 'number') {
      if (typeof pv === 'number' && Number.isFinite(pv)) out[k] = pv;
    } else if (typeof tv === 'boolean') {
      if (typeof pv === 'boolean') out[k] = pv;
    } else if (typeof tv === 'string') {
      if (typeof pv === 'string' && pv.length < 64) out[k] = pv;
      else if (k === 'aspect' && typeof pv === 'number' && Number.isFinite(pv)) out[k] = pv;
    }
  }
  return out;
}

export function setPath(obj, path, value) {
  const parts = path.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]] ??= {};
  o[parts[parts.length - 1]] = value;
}

export function getPath(obj, path) {
  let o = obj;
  for (const p of path.split('.')) {
    if (o == null) return undefined;
    o = o[p];
  }
  return o;
}

export function patchFor(path, value) {
  const out = {};
  setPath(out, path, value);
  return out;
}

function has(name, token) {
  return new RegExp(`(^|[^A-Z0-9])${token}([^A-Z0-9]|$)`).test(name);
}

export function detectFromName(fileName) {
  const name = String(fileName).toUpperCase().replace(/\.[A-Z0-9]{2,5}$/, '');
  const projection = {};
  const pass = {};

  const fish = /(^|[^A-Z0-9])FISHEYE[ _-]?(\d{3})([^0-9]|$)/.exec(name);
  if (has(name, 'MKX200')) Object.assign(projection, { type: 'fisheye', fov: 200 });
  else if (has(name, 'MKX220') || has(name, 'VRCA220')) Object.assign(projection, { type: 'fisheye', fov: 220 });
  else if (has(name, 'RF52')) Object.assign(projection, { type: 'fisheye', fov: 190 });
  else if (fish) Object.assign(projection, { type: 'fisheye', fov: Math.min(240, Math.max(120, Number(fish[2]))) });
  else if (has(name, 'FISHEYE') || has(name, 'F180') || has(name, '180F')) Object.assign(projection, { type: 'fisheye', fov: 180 });
  else if (has(name, 'EAC') || has(name, 'EAC360')) Object.assign(projection, { type: 'eac', fov: 360 });
  else if (/(^|[^0-9])360([^0-9P]|$)/.test(name) || has(name, '270')) Object.assign(projection, { type: 'equirect', fov: 360 });
  else if (/(^|[^0-9])180(X180)?([^0-9P]|$)/.test(name) || has(name, 'VR180')) Object.assign(projection, { type: 'equirect', fov: 180 });

  if (has(name, 'RL')) Object.assign(projection, { stereo: 'sbs', swap: true });
  else if (has(name, 'BT')) Object.assign(projection, { stereo: 'tb', swap: true });
  else if (has(name, 'LR') || has(name, 'SBS') || has(name, 'HSBS') || has(name, '3DH')) projection.stereo = 'sbs';
  else if (has(name, 'TB') || has(name, 'OU') || has(name, 'HOU') || has(name, '3DV') || has(name, 'OVERUNDER')) projection.stereo = 'tb';
  else if (has(name, 'MONO') || has(name, '2D')) projection.stereo = 'mono';

  if (has(name, 'ALPHA')) {
    pass.key = 'alpha';
    pass.on = true;
    if (!projection.type) Object.assign(projection, { type: 'fisheye', fov: 190 });
  }

  const out = {};
  if (Object.keys(projection).length) out.projection = projection;
  if (Object.keys(pass).length) out.pass = pass;
  return out;
}

export function describeProjection(p) {
  if (!p) return '';
  const kind = p.type === 'flat' ? 'Flat' : p.type === 'eac' ? '360° cube' : p.type === 'fisheye' ? `Fisheye ${Math.round(p.fov)}°` : `${Math.round(p.fov)}°`;
  const st = p.stereo === 'sbs' ? ' SBS' : p.stereo === 'tb' ? ' TB' : p.stereo === 'mono' ? ' 2D' : '';
  return kind + st;
}

export function resolveStereo(projection, w, h) {
  if (projection.stereo !== 'auto') return projection.stereo;
  if (!w || !h) return 'mono';
  const a = w / h;
  if (projection.type === 'flat' || projection.type === 'eac') return 'mono';
  if (projection.type === 'equirect' && projection.fov >= 300) {
    if (a <= 1.2) return 'tb';
    if (a >= 3.5) return 'sbs';
    return 'mono';
  }
  if (a >= 1.7) return 'sbs';
  if (a <= 0.6) return 'tb';
  return 'mono';
}

export function fmtTime(t) {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const s = Math.floor(t % 60);
  const m = Math.floor((t / 60) % 60);
  const h = Math.floor(t / 3600);
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}
