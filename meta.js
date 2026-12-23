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

import fsp from 'node:fs/promises';
import path from 'node:path';

const FIXED32 = 2 ** 32;

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

function fovFromBounds(left, right) {
  const fov = 360 * (1 - left - right);
  if (!(fov > 30)) return 360;
  if (Math.abs(fov - 180) < 4) return 180;
  return fov > 350 ? 360 : Math.round(fov);
}

async function boxHeader(fh, pos, end) {
  const h = await readAt(fh, pos, 16);
  if (h.length < 8) return null;
  let size = h.readUInt32BE(0);
  let head = 8;
  if (size === 1) {
    if (h.length < 16) return null;
    size = Number(h.readBigUInt64BE(8));
    head = 16;
  } else if (size === 0) size = end - pos;
  if (size < head || pos + size > end) return null;
  return { type: h.toString('latin1', 4, 8), start: pos + head, end: pos + size, next: pos + size };
}

async function boxes(fh, start, end, only = null) {
  const out = [];
  let pos = start;
  for (let n = 0; pos + 8 <= end && n < 4000; n++) {
    const b = await boxHeader(fh, pos, end);
    if (!b) break;
    if (!only || b.type === only) out.push(b);
    if (only && b.type === only) break;
    pos = b.next;
  }
  return out;
}

const child = async (fh, parent, type) => (parent ? (await boxes(fh, parent.start, parent.end, type))[0] ?? null : null);

async function mp4Meta(fh, size) {
  const moov = (await boxes(fh, 0, size, 'moov'))[0];
  if (!moov) return null;
  for (const trak of (await boxes(fh, moov.start, moov.end)).filter((b) => b.type === 'trak')) {
    const kids = await boxes(fh, trak.start, trak.end);
    const mdia = kids.find((b) => b.type === 'mdia');
    const hdlr = await child(fh, mdia, 'hdlr');
    if (!hdlr) continue;
    const hb = await readAt(fh, hdlr.start, Math.min(hdlr.end - hdlr.start, 200));
    if (hb.toString('latin1', 8, 12) !== 'vide') continue;
    const fromYouTube = hb.toString('latin1', 24).includes('produced by Google');

    let type = null;
    let fov = 360;
    let stereo = null;

    for (const u of kids.filter((b) => b.type === 'uuid')) {
      const xml = (await readAt(fh, u.start + 16, Math.min(u.end - u.start - 16, 8192))).toString('utf8');
      if (!/GSpherical:Spherical>\s*true/i.test(xml)) continue;
      if (/GSpherical:ProjectionType>\s*equirectangular/i.test(xml)) type = 'equirect';
      const mode = /GSpherical:StereoMode>\s*([\w-]+)/i.exec(xml)?.[1].toLowerCase();
      stereo = mode === 'left-right' ? 'sbs' : mode === 'top-bottom' ? 'tb' : 'mono';
      const full = Number(/GSpherical:FullPanoWidthPixels>\s*(\d+)/i.exec(xml)?.[1]);
      const crop = Number(/GSpherical:CroppedAreaImageWidthPixels>\s*(\d+)/i.exec(xml)?.[1]);
      if (full > 0 && crop > 0 && crop < full) fov = fovFromBounds((1 - crop / full) / 2, (1 - crop / full) / 2);
    }

    const stsd = await child(fh, await child(fh, await child(fh, mdia, 'minf'), 'stbl'), 'stsd');
    const entry = stsd ? (await boxes(fh, stsd.start + 8, stsd.end))[0] : null;
    const inEntry = entry ? await boxes(fh, entry.start + 78, entry.end) : [];
    const st3d = inEntry.find((b) => b.type === 'st3d');
    const sv3d = inEntry.find((b) => b.type === 'sv3d');
    let st3dMode = null;
    if (st3d) {
      st3dMode = (await readAt(fh, st3d.start + 4, 1))[0];
      stereo = st3dMode === 1 ? 'tb' : st3dMode === 2 ? 'sbs' : st3dMode === 0 ? 'mono' : stereo;
    }
    const proj = await child(fh, sv3d, 'proj');
    for (const p of proj ? await boxes(fh, proj.start, proj.end) : []) {
      if (p.type === 'equi') {
        type = 'equirect';
        const b = await readAt(fh, p.start + 4, 16);
        if (b.length === 16) fov = fovFromBounds(b.readUInt32BE(8) / FIXED32, b.readUInt32BE(12) / FIXED32);
      } else if (p.type === 'ytmp') {
        type = 'eac'; 
        fov = 360;
      }
    }
    if (!type && !sv3d && st3dMode === 0 && fromYouTube) type = 'eac';

    if (type) return { type, fov, stereo: stereo ?? 'mono' };
    if (stereo === 'sbs' || stereo === 'tb') return { stereo };
    return null;
  }
  return null;
}

const ID = { segment: 0x18538067, tracks: 0x1654ae6b, cluster: 0x1f43b675, entry: 0xae, video: 0xe0, stereo: 0x53b8, projection: 0x7670, projType: 0x7671, projPrivate: 0x7672 };

function vint(buf, pos, isId) {
  const first = buf[pos];
  if (!first) return null;
  let len = 1;
  let mask = 0x80;
  while (!(first & mask)) {
    mask >>= 1;
    len++;
  }
  if (pos + len > buf.length) return null;
  let value = isId ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !isId && allOnes };
}

function* elements(buf, start, end) {
  let pos = start;
  while (pos < end) {
    const id = vint(buf, pos, true);
    const size = id ? vint(buf, pos + id.len, false) : null;
    if (!size) return;
    const from = pos + id.len + size.len;
    const to = size.unknown ? end : from + size.value;
    yield { id: id.value, start: from, end: Math.min(to, end), whole: to <= end };
    pos = to;
  }
}

const find = (buf, parent, id) => {
  for (const e of elements(buf, parent.start, parent.end)) if (e.id === id) return e;
  return null;
};
const uint = (buf, e) => (e && e.end > e.start && e.end - e.start <= 6 ? buf.readUIntBE(e.start, e.end - e.start) : null);

async function webmMeta(fh, size) {
  const buf = await readAt(fh, 0, Math.min(size, 1 << 20));
  const segment = find(buf, { start: 0, end: buf.length }, ID.segment);
  if (!segment) return null;
  for (const top of elements(buf, segment.start, segment.end)) {
    if (top.id === ID.cluster) break;
    if (top.id !== ID.tracks || !top.whole) continue;
    for (const entry of elements(buf, top.start, top.end)) {
      const video = entry.id === ID.entry ? find(buf, entry, ID.video) : null;
      if (!video) continue;
      const out = {};
      const mode = uint(buf, find(buf, video, ID.stereo));
      if (mode === 0) out.stereo = 'mono';
      else if (mode === 1 || mode === 11) Object.assign(out, { stereo: 'sbs', swap: mode === 11 });
      else if (mode === 3 || mode === 2) Object.assign(out, { stereo: 'tb', swap: mode === 2 });
      const projection = find(buf, video, ID.projection);
      if (projection) {
        const kind = uint(buf, find(buf, projection, ID.projType));
        const priv = find(buf, projection, ID.projPrivate);
        if (kind === 1) {
          out.type = 'equirect';
          out.fov = priv && priv.end - priv.start >= 20 ? fovFromBounds(buf.readUInt32BE(priv.start + 12) / FIXED32, buf.readUInt32BE(priv.start + 16) / FIXED32) : 360;
        } else if (kind === 2 || (kind === 3 && priv && buf.toString('latin1', priv.start, Math.min(priv.end, priv.start + 64)).includes('ytmp'))) {
          out.type = 'eac';
          out.fov = 360;
        }
      }
      if (out.type) return { stereo: 'mono', ...out };
      return out.stereo === 'sbs' || out.stereo === 'tb' ? out : null;
    }
  }
  return null;
}

export async function readVideoMeta(file) {
  const ext = path.extname(file).toLowerCase();
  let fh = null;
  try {
    fh = await fsp.open(file, 'r');
    const { size } = await fh.stat();
    return ext === '.webm' || ext === '.mkv' ? await webmMeta(fh, size) : await mp4Meta(fh, size);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}
