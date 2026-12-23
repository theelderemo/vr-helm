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

import { THREE, VideoScene } from '/shared/scene.js';
import { Sync } from '/shared/sync.js';
import { MediaController } from '/shared/player.js';
import { DEFAULT_STATE, MEDIA_KEYS, clone, deepMerge, getPath, setPath, patchFor, describeProjection, fmtTime } from '/shared/state.js';

const $ = (id) => document.getElementById(id);
const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) n.setAttribute(k, v);
  }
  n.append(...children.filter((c) => c !== null && c !== undefined));
  return n;
}

const state = clone(DEFAULT_STATE);
let viewers = [];
let lib = { dirs: [], items: [] };
let presets = {};
let info = { viewerUrls: [], adbUrl: '' };

const local = { livePreview: true, pcAudio: false, follow: true };
try {
  Object.assign(local, JSON.parse(localStorage.getItem('vrhelm.local') ?? '{}'));
} catch {
  /* defaults */
}
function saveLocal() {
  try {
    localStorage.setItem('vrhelm.local', JSON.stringify(local));
  } catch {
    /* private mode */
  }
}

const refreshers = [];
let refreshQueued = false;
function refreshAll() {
  refreshQueued = false;
  for (const f of refreshers) f();
}
function queueRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(refreshAll);
}

function set(path, value) {
  setPath(state, path, value);
  sync.patch(patchFor(path, value));
  afterLocalChange();
}

function setMany(patch) {
  deepMerge(state, patch);
  sync.patch(patch);
  afterLocalChange();
}

function afterLocalChange() {
  applyPreview();
  queueRefresh();
}

let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, 3200);
}

const pvVideo = $('pvVideo');
const previewCtl = new MediaController(pvVideo, { audio: false });
const vscene = new VideoScene(pvVideo, { preview: true });
vscene.setState(state);

const canvas = $('preview');
const wrap = $('previewWrap');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true });
renderer.setClearColor(0x000000, 0);
const camera = new THREE.PerspectiveCamera(85, 16 / 9, 0.05, 100);
camera.layers.enable(1); // left-eye picture

const headQ = new THREE.Quaternion();
let headAt = 0;
const IDENTITY = new THREE.Quaternion();

function applyPreview(opt) {
  previewCtl.audio = !!local.pcAudio;
  if (local.livePreview) previewCtl.apply(state, opt);
  else previewCtl.apply({ ...state, media: null });
}

previewCtl.onEnded = () => {
  if (!viewers.length) sync.send({ t: 'event', e: 'ended' });
};

new ResizeObserver(() => {
  const w = Math.max(2, wrap.clientWidth);
  const h = Math.max(2, wrap.clientHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}).observe(wrap);

function headFresh() {
  return performance.now() - headAt < 1500;
}

function primary() {
  return viewers.find((v) => v.primary) ?? viewers[0] ?? null;
}

const sync = new Sync({
  role: 'control',
  name: 'PC',
  onOpen: () => queueRefresh(),
  onClose: () => {
    viewers = [];
    queueRefresh();
  },
  onMessage: (msg) => {
    switch (msg.t) {
      case 'state':
        for (const k of Object.keys(msg.state)) state[k] = msg.state[k];
        applyPreview({ pos: msg.pos });
        markActive();
        queueRefresh();
        break;
      case 'patch':
        deepMerge(state, msg.patch);
        applyPreview();
        queueRefresh();
        break;
      case 'viewers': {
        const now = performance.now();
        viewers = msg.list.map((v) => ({ ...v, at: now }));
        queueRefresh();
        break;
      }
      case 'status': {
        const v = viewers.find((x) => x.id === msg.id);
        if (v) {
          v.status = msg.s;
          v.at = performance.now();
        }
        break;
      }
      case 'pose': {
        const pv = primary();
        if (!pv || pv.id === msg.id) {
          headQ.set(msg.q[0], msg.q[1], msg.q[2], msg.q[3]).normalize();
          headAt = performance.now();
        }
        break;
      }
      case 'error':
        toast(msg.msg);
        break;
      default:
        break;
    }
  },
});

function clock() {
  const pv = primary();
  const s = pv?.status;
  if (s && state.media && s.mediaId === state.media.id && s.ready > 0) {
    let t = s.time;
    if (!s.paused && !s.seeking && s.ready >= 3) t += ((performance.now() - pv.at) / 1000) * state.playback.rate;
    if (s.dur) t = Math.min(t, s.dur);
    return { time: t, dur: s.dur, playing: !s.paused, src: 'headset', s };
  }
  const st = previewCtl.status();
  if (state.media && st.mediaId === state.media.id) return { time: st.time, dur: st.dur, playing: !st.paused, src: 'preview', s: st };
  return { time: 0, dur: 0, playing: false, src: 'none', s: null };
}

const panels = $('panels');

function section(title, { open = true, action = null } = {}) {
  const body = el('div', { class: 'body' });
  const summary = el('summary', {}, title);
  if (action) {
    summary.append(
      el('button', {
        class: 'sum-btn',
        text: action.label,
        title: action.title ?? '',
        onclick: (e) => {
          e.preventDefault();
          action.run();
        },
      }),
    );
  }
  const d = el('details', {}, summary, body);
  d.open = open;
  panels.append(d);
  return body;
}

function slider(parent, o) {
  const def = o.def ?? getPath(DEFAULT_STATE, o.path);
  const digits = o.digits ?? (o.step >= 1 ? 0 : o.step >= 0.1 ? 1 : o.step >= 0.01 ? 2 : 3);
  const range = el('input', { type: 'range', min: o.min, max: o.max, step: o.step });
  const num = el('input', { type: 'number', min: o.min, max: o.max, step: o.step });
  const label = el('label', { text: o.label, title: `${o.title ? `${o.title}\n` : ''}Double-click to reset` });
  label.addEventListener('dblclick', () => set(o.path, def));
  range.addEventListener('input', () => set(o.path, Number(range.value)));
  num.addEventListener('change', () => {
    const v = Number(num.value);
    if (Number.isFinite(v)) set(o.path, clamp(v, o.min, o.max));
  });
  const row = el('div', { class: 'row' }, label, range, num);
  parent.append(row);
  refreshers.push(() => {
    if (o.show) row.hidden = !o.show();
    if (o.range) {
      const [mn, mx] = o.range();
      range.min = num.min = mn;
      range.max = num.max = mx;
    }
    const v = Number(getPath(state, o.path)) || 0;
    if (document.activeElement !== range) range.value = v;
    if (document.activeElement !== num) num.value = v.toFixed(digits);
  });
  return row;
}

function segmented(parent, { label, options, get, pick, show, stack = false }) {
  const buttons = options.map(([value, text, title]) => el('button', { text, title, onclick: () => pick(value) }));
  const seg = el('div', { class: 'seg' }, ...buttons);
  const row = label ? el('div', { class: stack ? 'row wide stack' : 'row wide' }, el('label', { text: label }), seg) : seg;
  parent.append(row);
  refreshers.push(() => {
    const cur = get();
    buttons.forEach((b, i) => b.classList.toggle('on', options[i][0] === cur));
    if (show) row.hidden = !show();
  });
  return row;
}

function check(parent, { label, title, get, put }) {
  const input = el('input', { type: 'checkbox' });
  input.addEventListener('change', () => put(input.checked));
  parent.append(el('label', { class: 'check', title }, input, label));
  refreshers.push(() => {
    input.checked = !!get();
  });
  return input;
}

const stateCheck = (parent, path, label, title) => check(parent, { label, title, get: () => getPath(state, path), put: (v) => set(path, v) });

function buildPanels() {
  let body = section('Format', {
    action: { label: 'Auto', title: 'Reset every setting of this video and re-detect the format from the file (its VR metadata, else its name)', run: () => sync.cmd('resetMedia') },
  });
  const projKind = () => (state.projection.type === 'flat' ? 'flat' : state.projection.type === 'fisheye' ? 'fisheye' : state.projection.type === 'eac' ? 'eac' : state.projection.fov >= 270 ? '360' : '180');
  segmented(body, {
    label: 'Projection',
    stack: true,
    options: [['flat', 'Flat'], ['180', '180°'], ['360', '360°'], ['fisheye', 'Fisheye'], ['eac', 'Cube', '360° stored as six cube faces in a 3 × 2 grid (equi-angular cubemap): what YouTube 360° downloads use']],
    get: projKind,
    pick: (v) => {
      const p = { flat: { type: 'flat', fov: 90 }, 180: { type: 'equirect', fov: 180 }, 360: { type: 'equirect', fov: 360 }, fisheye: { type: 'fisheye', fov: 190 }, eac: { type: 'eac', fov: 360 } }[v];
      setMany({ projection: p });
    },
  });
  segmented(body, {
    label: 'Lens',
    options: [[180, '180°'], [190, '190°', 'Canon RF 5.2 / common 190° exports'], [200, '200°', 'MKX200'], [220, '220°', 'MKX220 / VRCA220']],
    get: () => state.projection.fov,
    pick: (v) => set('projection.fov', v),
    show: () => state.projection.type === 'fisheye',
  });
  slider(body, {
    path: 'projection.fov',
    label: 'Angle',
    min: 30,
    max: 360,
    step: 1,
    def: 180,
    title: 'Flat: how wide the screen looks. 180/360/fisheye: how many degrees the picture covers.',
    range: () => (state.projection.type === 'flat' ? [30, 160] : state.projection.type === 'fisheye' ? [120, 240] : [120, 360]),
    show: () => state.projection.type !== 'eac',
  });
  slider(body, { path: 'projection.lens', label: 'Lens trim', min: -0.4, max: 0.4, step: 0.01, title: 'Fine-tunes the fisheye curve if straight lines bow', show: () => state.projection.type === 'fisheye' });
  segmented(body, {
    label: 'Stereo',
    options: [['auto', 'Auto', 'Guess from the frame shape'], ['mono', '2D'], ['sbs', 'SBS', 'Left / right'], ['tb', 'TB', 'Top / bottom']],
    get: () => state.projection.stereo,
    pick: (v) => set('projection.stereo', v),
  });
  const aspectSel = el(
    'select',
    {},
    ...[['auto', 'Auto'], ['1.7778', '16:9'], ['2.3889', '21:9'], ['2', '2:1'], ['1.3333', '4:3'], ['1', '1:1']].map(([v, t]) => el('option', { value: v, text: t })),
  );
  aspectSel.addEventListener('change', () => set('projection.aspect', aspectSel.value === 'auto' ? 'auto' : Number(aspectSel.value)));
  const aspectRow = el('div', { class: 'row wide' }, el('label', { text: 'Aspect' }), aspectSel);
  body.append(aspectRow);
  refreshers.push(() => {
    aspectRow.hidden = state.projection.type !== 'flat';
    const a = state.projection.aspect;
    const opt = typeof a === 'number' ? [...aspectSel.options].find((o) => Math.abs(Number(o.value) - a) < 0.01) : null;
    if (document.activeElement !== aspectSel) aspectSel.value = opt ? opt.value : 'auto';
  });
  let checks = el('div', { class: 'checks' });
  body.append(checks);
  stateCheck(checks, 'projection.swap', 'Swap eyes', 'Use if depth looks inside-out');
  stateCheck(checks, 'projection.mono', 'Force 2D', 'Show the same eye image to both eyes');

  body = section('Position', { action: { label: 'Reset', run: () => setMany({ view: clone(DEFAULT_STATE.view) }) } });
  slider(body, { path: 'view.yaw', label: 'Rotation', min: -180, max: 180, step: 0.5, title: 'Turn the video left / right' });
  slider(body, { path: 'view.pitch', label: 'Tilt', min: -90, max: 90, step: 0.5, title: 'Tilt the video up / down (e.g. for watching lying down)' });
  slider(body, { path: 'view.roll', label: 'Roll', min: -180, max: 180, step: 0.5 });
  slider(body, { path: 'view.zoom', label: 'Zoom', min: 0.3, max: 4, step: 0.01 });
  slider(body, { path: 'view.y', label: 'Height', min: -0.8, max: 0.8, step: 0.005, title: 'Move the picture up / down' });
  slider(body, { path: 'view.x', label: 'Shift', min: -0.8, max: 0.8, step: 0.005, title: 'Move the picture left / right' });
  slider(body, { path: 'view.z', label: 'Depth', min: -0.8, max: 0.8, step: 0.005, title: 'Move the picture closer / further' });
  slider(body, { path: 'view.stereoH', label: 'Stereo H', min: -10, max: 10, step: 0.05, title: 'Horizontal stereo offset (IPD / convergence correction), degrees' });
  slider(body, { path: 'view.stereoV', label: 'Stereo V', min: -5, max: 5, step: 0.05, title: 'Vertical stereo offset (fixes eyes that are not level), degrees' });
  body.append(
    el(
      'div',
      { class: 'btns' },
      el('button', { text: 'Centre on gaze', title: 'Bring the middle of the video to where the headset is looking (double-click the preview)', onclick: () => centreOnGaze(true) }),
      el('button', { text: 'Centre, level', title: 'Face the headset direction but keep the horizon level (R)', onclick: () => centreOnGaze(false) }),
      el('button', { text: 'Level roll', onclick: () => set('view.roll', 0) }),
    ),
  );

  body = section('Picture', { action: { label: 'Reset', run: () => setMany({ image: clone(DEFAULT_STATE.image) }) } });
  slider(body, { path: 'image.brightness', label: 'Brightness', min: -0.5, max: 0.5, step: 0.01 });
  slider(body, { path: 'image.contrast', label: 'Contrast', min: 0.5, max: 2, step: 0.01 });
  slider(body, { path: 'image.saturation', label: 'Saturation', min: 0, max: 2, step: 0.01 });
  slider(body, { path: 'image.gamma', label: 'Gamma', min: 0.4, max: 2.5, step: 0.01 });
  slider(body, { path: 'image.hue', label: 'Hue', min: -180, max: 180, step: 1 });
  slider(body, { path: 'image.temperature', label: 'Warmth', min: -1, max: 1, step: 0.01 });
  slider(body, { path: 'image.sharpen', label: 'Sharpness', min: 0, max: 2, step: 0.01 });

  body = section('Passthrough', { action: { label: 'Reset', run: () => setMany({ pass: clone(DEFAULT_STATE.pass) }) } });
  checks = el('div', { class: 'checks' });
  body.append(checks);
  stateCheck(checks, 'pass.on', 'Show the real room', 'Where there is no picture (and where it is keyed out) the headset cameras show through (P)');
  const passHint = el('div', { class: 'hint' });
  body.append(passHint);
  refreshers.push(() => {
    const s = primary()?.status;
    passHint.hidden = !(s?.xr?.presenting && s.xr.mode !== 'immersive-ar');
    passHint.textContent = 'This headset session is VR-only, so the room cannot be shown.';
  });
  slider(body, { path: 'pass.dim', label: 'Room dim', min: 0, max: 1, step: 0.01, title: 'Darken the real room' });
  slider(body, { path: 'pass.opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, title: 'See through the whole picture' });
  slider(body, { path: 'pass.feather', label: 'Soft edge', min: 0, max: 0.5, step: 0.005 });
  slider(body, { path: 'pass.window', label: 'Window', min: 0, max: 120, step: 1, title: 'Limit the picture to a round window of this radius (degrees). 0 = off.' });
  segmented(body, {
    label: 'Cut-out',
    options: [['none', 'Off'], ['chroma', 'Chroma key', 'Remove a background colour (green / blue screen)'], ['alpha', 'Packed α', 'DeoVR-style *_ALPHA fisheye files: the matte is stored in the red channel beside the fisheye circles']],
    get: () => state.pass.key,
    pick: (v) => set('pass.key', v),
  });
  const colorInput = el('input', { type: 'color' });
  colorInput.addEventListener('input', () => {
    const h = colorInput.value;
    set('pass.color', [1, 3, 5].map((i) => r3(parseInt(h.slice(i, i + 2), 16) / 255)));
  });
  const pickBtn = el('button', { text: 'Pick from preview', onclick: () => setPicking(!picking) });
  const keyRow = el('div', { class: 'row wide' }, el('label', { text: 'Key colour' }), el('div', { class: 'btns' }, colorInput, pickBtn));
  body.append(keyRow);
  const isChroma = () => state.pass.key === 'chroma';
  refreshers.push(() => {
    keyRow.hidden = !isChroma();
    pickBtn.classList.toggle('primary', picking);
    if (document.activeElement !== colorInput) colorInput.value = `#${state.pass.color.map((c) => Math.round(clamp(c, 0, 1) * 255).toString(16).padStart(2, '0')).join('')}`;
  });
  slider(body, { path: 'pass.similarity', label: 'Tolerance', min: 0, max: 0.6, step: 0.005, show: isChroma, title: 'How close to the key colour a pixel must be to disappear' });
  slider(body, { path: 'pass.smoothness', label: 'Softness', min: 0, max: 0.4, step: 0.005, show: isChroma });
  slider(body, { path: 'pass.spill', label: 'Spill', min: 0, max: 0.6, step: 0.005, show: isChroma, title: 'Remove the coloured fringe left on edges' });

  body = section('Playback', { open: false });
  slider(body, { path: 'playback.rate', label: 'Speed', min: 0.25, max: 3, step: 0.05, def: 1 });
  segmented(body, {
    label: 'At the end',
    options: [['stop', 'Stop'], ['next', 'Next in folder']],
    get: () => state.playback.onEnd,
    pick: (v) => set('playback.onEnd', v),
  });

  body = section('Presets', { open: false });
  const presetName = el('input', { type: 'text', placeholder: 'Preset name', maxlength: 60 });
  body.append(
    el(
      'div',
      { class: 'pathrow' },
      presetName,
      el('button', {
        text: 'Save',
        onclick: async () => {
          const name = presetName.value.trim();
          if (!name) return toast('Give the preset a name first');
          const data = {};
          for (const k of MEDIA_KEYS) data[k] = clone(state[k]);
          const res = await post('/api/presets', { name, data });
          if (res.presets) {
            presets = res.presets;
            presetName.value = '';
            queueRefresh();
          }
        },
      }),
    ),
  );
  const presetList = el('div', { class: 'body', style: 'padding:0' });
  body.append(presetList, el('div', { class: 'hint', text: 'A preset stores format, position, picture and passthrough. Each video also remembers its own settings and where you stopped.' }));
  refreshers.push(() => {
    const names = Object.keys(presets).sort();
    const sig = names.join('\n');
    if (presetList.dataset.sig === sig) return;
    presetList.dataset.sig = sig;
    presetList.replaceChildren(
      ...names.map((name) =>
        el(
          'div',
          { class: 'preset' },
          el('span', { text: name }),
          el('button', { text: 'Apply', onclick: () => sync.cmd('preset', { name }) }),
          el('button', {
            class: 'icon',
            text: '✕',
            title: 'Delete preset',
            onclick: async () => {
              const res = await fetch(`/api/presets?name=${encodeURIComponent(name)}`, { method: 'DELETE' }).then((r) => r.json());
              presets = res.presets ?? presets;
              queueRefresh();
            },
          }),
        ),
      ),
    );
  });

  body = section('Headset & preview', { open: false });
  slider(body, { path: 'render.scale', label: 'Render scale', min: 0.7, max: 2, step: 0.05, title: 'Eye-buffer resolution. Higher is sharper but heavier.\nApplies the next time the headset presses Enter VR.' });
  slider(body, { path: 'render.foveation', label: 'Foveation', min: 0, max: 1, step: 0.05, title: 'Lower resolution at the edges of the lenses to save GPU. 0 = off.' });
  slider(body, { path: 'render.smooth', label: 'Smoothing', min: 0, max: 0.3, step: 0.01, title: 'Eases position changes in the headset (seconds)' });
  checks = el('div', { class: 'checks' });
  body.append(checks);
  stateCheck(checks, 'render.autoPause', 'Pause when the headset comes off');
  stateCheck(checks, 'render.grid', 'Orientation grid');
  stateCheck(checks, 'render.hq', 'Compositor video layer (experimental)', 'For plain 180°/360° video with no zoom, picture or cut-out changes, hand the video straight to the headset compositor (WebXR media layer). Sharper and lighter; switches off automatically when an adjustment needs the shader.');
  check(checks, {
    label: 'Live video in this preview',
    title: 'Turn off if this PC struggles to decode the file; the headset is not affected',
    get: () => local.livePreview,
    put: (v) => {
      local.livePreview = v;
      saveLocal();
      applyPreview({ pos: clock().time });
    },
  });
  check(checks, {
    label: 'Sound on this PC too',
    get: () => local.pcAudio,
    put: (v) => {
      local.pcAudio = v;
      saveLocal();
      applyPreview();
    },
  });
  const urls = el('div', { class: 'urls' });
  body.append(el('div', { class: 'hint', text: 'Open in the headset browser (same Wi-Fi):' }), urls);
  refreshers.push(() => {
    const list = info.viewerUrls ?? [];
    const sig = list.join('\n');
    if (urls.dataset.sig === sig) return;
    urls.dataset.sig = sig;
    urls.replaceChildren(...list.map((u) => el('code', { text: u, title: 'Click to copy', onclick: () => copy(u) })));
  });
  body.append(el('div', { class: 'hint', text: 'First visit: choose Advanced → Proceed on the certificate warning, then press Enter VR once.' }));
}

async function post(url, data) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const j = await r.json();
    if (j.error) toast(j.error);
    return j;
  } catch {
    toast('The server did not answer');
    return {};
  }
}

function copy(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast(`Copied ${text}`),
    () => toast(text),
  );
}

function fmtSize(n) {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / (1 << 20)))} MB`;
}

async function loadLibrary(rescan = false) {
  try {
    lib = await fetch(`/api/library${rescan ? '?rescan=1' : ''}`).then((r) => r.json());
  } catch {
    toast('Could not read the library');
  }
  renderLibrary();
}

function renderLibrary() {
  const list = $('libList');
  const q = $('search').value.trim().toLowerCase();
  const frag = document.createDocumentFragment();

  const links = lib.links ?? [];
  if (!lib.dirs?.length && !links.length) {
    frag.append(
      el(
        'div',
        { class: 'empty' },
        'No videos yet.',
        el('br'),
        el('br'),
        el('div', { class: 'btns' }, el('button', { class: 'primary', text: 'Add a video folder', onclick: openFolderDialog }), el('button', { text: 'Open a link', onclick: () => openLinkDialog() })),
      ),
    );
    list.replaceChildren(frag);
    return;
  }

  let shown = 0;
  let folder = null;
  for (const it of links) {
    if (q && !it.name.toLowerCase().includes(q) && !it.folder.toLowerCase().includes(q)) continue;
    shown++;
    if (it.folder !== folder) {
      folder = it.folder;
      const name = folder;
      frag.append(
        el(
          'div',
          { class: 'folder' },
          el('span', { text: `🔗 ${name}`, title: name }),
          el('button', { class: 'x', text: '✕', title: 'Remove these links from the list', onclick: () => removeLink({ removeFolder: name }) }),
        ),
      );
    }
    frag.append(
      el(
        'div',
        { class: 'linkrow' },
        el(
          'button',
          { class: 'item', title: it.name, 'data-id': it.id, onclick: () => sync.cmd('load', { id: it.id }) },
          el('span', { class: 'name', text: it.name }),
          el('span', { class: 'meta' }, it.tags ? el('span', { class: 'tag', text: `${it.tags} · `}) : null, [it.host, it.size ? fmtSize(it.size) : ''].filter(Boolean).join(' · ')),
        ),
        el('button', { class: 'x', text: '✕', title: 'Remove this link from the list', onclick: () => removeLink({ remove: it.id }) }),
      ),
    );
  }

  const roots = el('div', { class: 'roots' });
  for (const d of lib.dirs) {
    roots.append(
      el(
        'div',
        { class: 'root', title: d },
        el('span', { text: d }),
        el('button', {
          text: '✕',
          title: 'Stop sharing this folder (files are not touched)',
          onclick: async () => {
            const res = await post('/api/dirs', { remove: d });
            if (res.items) {
              lib = res;
              renderLibrary();
            }
          },
        }),
      ),
    );
  }
  frag.append(roots);

  folder = null;
  for (const it of lib.items) {
    if (q && !it.name.toLowerCase().includes(q) && !it.folder.toLowerCase().includes(q)) continue;
    if (++shown > 4000) break;
    if (it.folder !== folder) {
      folder = it.folder;
      frag.append(el('div', { class: 'folder' }, el('span', { text: folder, title: folder })));
    }
    const btn = el(
      'button',
      { class: 'item', title: it.name, 'data-id': it.id, onclick: () => sync.cmd('load', { id: it.id }) },
      el('span', { class: 'name', text: it.name }),
      el('span', { class: 'meta' }, it.tags ? el('span', { class: 'tag', text: `${it.tags} · ` }) : null, fmtSize(it.size)),
    );
    frag.append(btn);
  }
  if (!shown) frag.append(el('div', { class: 'empty', text: q ? 'Nothing matches the search.' : 'No video files (.mp4 .m4v .mov .webm .mkv) in these folders.' }));
  else if (!q && lib.dirs?.length && !lib.items.length) frag.append(el('div', { class: 'empty', text: 'No video files (.mp4 .m4v .mov .webm .mkv) in these folders.' }));
  list.replaceChildren(frag);
  markActive();
}

function markActive() {
  const id = state.media?.id;
  for (const n of $('libList').querySelectorAll('.item')) n.classList.toggle('active', n.dataset.id === id);
}

$('search').addEventListener('input', renderLibrary);
$('rescan').addEventListener('click', () => loadLibrary(true));
$('addFolder').addEventListener('click', openFolderDialog);
$('openLink').addEventListener('click', () => openLinkDialog());

async function removeLink(body) {
  const res = await post('/api/links', body);
  if (res.links) {
    lib = res;
    renderLibrary();
  }
}

const LINK_RE = /^(https?:\/\/\S+|magnet:\?\S+|[a-f0-9]{40})$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let debrid = { configured: false };
let rdEditing = false;
let linkJob = 0; 
let pendingTorrent = null;

async function call(url, data) {
  try {
    const r = await fetch(url, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    return await r.json();
  } catch {
    return { error: 'The server did not answer' };
  }
}

function linkStatus(text, bad = false) {
  const n = $('linkStatus');
  n.textContent = text;
  n.className = bad ? 'hint bad' : 'hint';
}

function linkBusy(on) {
  $('linkGo').disabled = on;
  $('linkCancel').hidden = !on;
}

async function submitLink(payload) {
  const job = ++linkJob;
  pendingTorrent = null;
  linkBusy(true);
  linkStatus(payload.torrent ? 'Asking Real-Debrid…' : 'Opening…');
  let res = await call('/api/open', payload);
  while (job === linkJob && res.pending) {
    const p = res.pending;
    pendingTorrent = p.torrent;
    const bits = [p.text];
    if (p.progress) bits.push(`${p.progress} %`);
    if (p.speed) bits.push(`${(p.speed / 1048576).toFixed(1)} MB/s`);
    linkStatus(`${bits.join(' · ')}${p.name ? ` — ${p.name}` : ''}. It starts by itself when ready; this window can be closed.`);
    await sleep(2500);
    if (job !== linkJob) return;
    res = await call('/api/open', { torrent: p.torrent });
  }
  if (job !== linkJob) return;
  pendingTorrent = null;
  linkBusy(false);
  if (res.library) {
    lib = res.library;
    renderLibrary();
  }
  if (res.error || !res.items?.length) {
    linkStatus(res.error ?? 'Nothing playable came back', true);
    if ($('linkModal').hidden) toast(res.error ?? 'Nothing playable came back');
    return;
  }
  $('linkUrl').value = '';
  linkStatus('');
  $('linkModal').hidden = true;
  toast(res.playing ? `Playing ${res.items[0].name}` : `${res.items.length} videos added under “${res.items[0].folder}” — pick one on the left`);
}

function cancelLink() {
  linkJob++;
  if (pendingTorrent) call('/api/open/cancel', { torrent: pendingTorrent });
  pendingTorrent = null;
  linkBusy(false);
  linkStatus('Cancelled');
}

function renderDebrid() {
  const st = $('rdState');
  const ok = debrid.configured && !debrid.error;
  if (!debrid.configured) st.textContent = 'Not connected — needed for magnets and file-host links';
  else if (debrid.error) st.textContent = debrid.error;
  else {
    const u = debrid.user ?? {};
    const until = u.expiration ? new Date(u.expiration) : null;
    st.textContent = `Connected as ${u.name || 'your account'}${u.type ? ` · ${u.type}` : ''}${until && !Number.isNaN(until.getTime()) ? ` until ${until.toLocaleDateString()}` : ''}`;
  }
  st.title = st.textContent;
  st.className = debrid.error ? 'hint bad' : 'hint';
  const showKey = !ok || rdEditing;
  $('rdKeyRow').hidden = !showKey;
  $('rdHelp').hidden = !showKey;
  $('rdChange').hidden = !ok || rdEditing;
  $('rdRemove').hidden = !debrid.configured || !!debrid.fromEnv;
  if (!ok) {
    $('rdTorrents').hidden = true;
    $('rdTorrentsHead').hidden = true;
  }
}

async function loadTorrents() {
  const res = await call('/api/debrid/torrents');
  const list = res.torrents ?? [];
  $('rdTorrents').hidden = $('rdTorrentsHead').hidden = !list.length;
  $('rdTorrents').replaceChildren(
    ...list.map((t) =>
      el(
        'button',
        { class: 'item', title: t.name, onclick: () => submitLink({ torrent: t.id }) },
        el('span', { class: 'name', text: t.name }),
        el('span', { class: 'meta', text: `${fmtSize(t.bytes)}${t.status === 'downloaded' ? '' : ` · ${t.status.replace(/_/g, ' ')} ${t.progress} %`}` }),
      ),
    ),
  );
}

async function refreshDebrid() {
  debrid = await call('/api/debrid');
  renderDebrid();
  if (debrid.configured && !debrid.error) loadTorrents();
}

async function saveDebridKey(token) {
  $('rdSave').disabled = true;
  const res = await call('/api/debrid', { token });
  $('rdSave').disabled = false;
  if (res.error && res.configured === undefined) {
    // the key was refused and nothing was saved
    $('rdState').textContent = res.error;
    $('rdState').className = 'hint bad';
    return;
  }
  $('rdKey').value = '';
  rdEditing = false;
  debrid = res;
  renderDebrid();
  if (debrid.configured && !debrid.error) loadTorrents();
}

function openLinkDialog(text = '', go = false) {
  $('linkModal').hidden = false;
  if (text) $('linkUrl').value = text;
  refreshDebrid();
  if (go && text) submitLink({ url: text });
  else {
    $('linkUrl').focus();
    $('linkUrl').select();
  }
}

$('linkGo').addEventListener('click', () => submitLink({ url: $('linkUrl').value }));
$('linkUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !$('linkGo').disabled) submitLink({ url: $('linkUrl').value });
});
$('linkCancel').addEventListener('click', cancelLink);
$('linkClose').addEventListener('click', () => {
  $('linkModal').hidden = true;
});
$('linkModal').addEventListener('pointerdown', (e) => {
  if (e.target === $('linkModal')) $('linkModal').hidden = true;
});
$('rdSave').addEventListener('click', () => $('rdKey').value.trim() && saveDebridKey($('rdKey').value.trim()));
$('rdKey').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && $('rdKey').value.trim()) saveDebridKey($('rdKey').value.trim());
});
$('rdChange').addEventListener('click', () => {
  rdEditing = true;
  renderDebrid();
  $('rdKey').focus();
});
$('rdRemove').addEventListener('click', () => saveDebridKey(''));

window.addEventListener('paste', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (t && (t.tagName === 'TEXTAREA' || t.isContentEditable || (t.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes(t.type)))) return;
  const text = (e.clipboardData?.getData('text') ?? '').trim();
  if (!LINK_RE.test(text) || !$('modal').hidden) return;
  e.preventDefault();
  openLinkDialog(text, true);
});

let fsCurrent = '';

async function browse(p) {
  let data;
  try {
    data = await fetch(`/api/fs?path=${encodeURIComponent(p ?? '')}`).then((r) => r.json());
  } catch {
    return toast('Could not read that folder');
  }
  fsCurrent = data.path;
  $('fsPath').value = data.path;
  $('fsUp').disabled = !data.parent;
  $('fsUp').onclick = () => browse(data.parent);
  $('fsDrives').replaceChildren(...(data.drives ?? []).map((d) => el('button', { text: d, onclick: () => browse(d) })));
  $('fsList').replaceChildren(
    ...(data.dirs.length ? data.dirs.map((d) => el('button', { text: `📁 ${d.name}`, onclick: () => browse(d.path) })) : [el('div', { class: 'empty', text: data.error ?? 'No sub-folders here.' })]),
  );
  $('fsInfo').textContent = data.videos ? `${data.videos} video file(s) directly in this folder` : '';
}

function openFolderDialog() {
  $('modal').hidden = false;
  browse(fsCurrent);
}

$('fsGo').addEventListener('click', () => browse($('fsPath').value));
$('fsPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') browse($('fsPath').value);
});
$('fsCancel').addEventListener('click', () => {
  $('modal').hidden = true;
});
$('modal').addEventListener('pointerdown', (e) => {
  if (e.target === $('modal')) $('modal').hidden = true;
});
$('fsAdd').addEventListener('click', async () => {
  const res = await post('/api/dirs', { add: $('fsPath').value });
  if (res.items) {
    lib = res;
    renderLibrary();
    $('modal').hidden = true;
  }
});

const seek = $('seek');
let seekingUntil = 0;
let lastSeekSent = 0;

function seekTo(t) {
  if (!state.media) return;
  sync.cmd('seek', { time: Math.max(0, t) });
}

function skip(d) {
  seekTo(clock().time + d);
}

function togglePlay() {
  if (!state.media) return toast('Pick a video first');
  const c = clock();
  if (state.playback.paused && c.dur > 0 && c.time >= c.dur - 0.3) seekTo(0); 
  set('playback.paused', !state.playback.paused);
}

seek.addEventListener('input', () => {
  seekingUntil = performance.now() + 600;
  const now = performance.now();
  if (now - lastSeekSent > 120) {
    lastSeekSent = now;
    seekTo(Number(seek.value));
  }
});
seek.addEventListener('change', () => {
  seekingUntil = performance.now() + 600;
  seekTo(Number(seek.value));
});

$('playBtn').addEventListener('click', togglePlay);
$('back5').addEventListener('click', () => skip(-5));
$('fwd5').addEventListener('click', () => skip(5));
$('back30').addEventListener('click', () => skip(-30));
$('fwd30').addEventListener('click', () => skip(30));
$('prevBtn').addEventListener('click', () => sync.cmd('prev'));
$('nextBtn').addEventListener('click', () => sync.cmd('next'));
$('rate').addEventListener('change', () => set('playback.rate', Number($('rate').value)));
$('loopBtn').addEventListener('click', () => set('playback.loop', !state.playback.loop));
$('muteBtn').addEventListener('click', () => set('playback.muted', !state.playback.muted));
$('volume').addEventListener('input', () => setMany({ playback: { volume: Number($('volume').value), muted: false } }));
$('abA').addEventListener('click', () => {
  const a = r2(clock().time);
  const ab = { ...state.playback.ab, a };
  if (ab.b <= a) ab.b = 0;
  setMany({ playback: { ab } });
});
$('abB').addEventListener('click', () => {
  const b = r2(clock().time);
  const ab = { ...state.playback.ab, b };
  if (b <= ab.a) return toast('B must be after A');
  ab.on = true;
  setMany({ playback: { ab } });
});
$('abBtn').addEventListener('click', () => {
  const ab = state.playback.ab;
  if (!ab.on && !(ab.b > ab.a)) return toast('Set A and B first');
  setMany({ playback: { ab: { ...ab, on: !ab.on } } });
});

refreshers.push(() => {
  const pb = state.playback;
  $('loopBtn').classList.toggle('on', pb.loop);
  $('abBtn').classList.toggle('on', pb.ab.on);
  $('muteBtn').textContent = pb.muted || pb.volume === 0 ? '🔇' : '🔊';
  if (document.activeElement !== $('volume')) $('volume').value = pb.muted ? 0 : pb.volume;
  const rate = $('rate');
  if (document.activeElement !== rate) {
    let opt = [...rate.options].find((o) => Math.abs(Number(o.value) - pb.rate) < 0.001);
    if (!opt) {
      rate.querySelector('[data-custom]')?.remove();
      opt = el('option', { value: String(pb.rate), text: `${r2(pb.rate)}×`, 'data-custom': '1' });
      rate.append(opt);
    }
    if (rate.value !== opt.value) rate.value = opt.value;
  }
  $('followBtn').classList.toggle('on', local.follow);
  $('gridBtn').classList.toggle('on', state.render.grid);
});

$('followBtn').addEventListener('click', () => {
  local.follow = !local.follow;
  saveLocal();
  queueRefresh();
});
$('gridBtn').addEventListener('click', () => set('render.grid', !state.render.grid));
$('urlBtn').addEventListener('click', () => info.viewerUrls?.[0] && copy(info.viewerUrls[0]));

function headsetSummary() {
  if (!sync.connected) return ['err', 'Server not reachable — is VR Helm still running?'];
  const pv = primary();
  if (!pv) return ['off', 'No headset connected'];
  const s = pv.status;
  const name = pv.name || 'Headset';
  const more = viewers.length > 1 ? ` (+${viewers.length - 1} more)` : '';
  if (!s) return ['wait', `${name} connected${more}`];
  if (!s.xr?.supported) return ['err', `${name}: ${s.xr?.problem || 'WebXR is not available'}`];
  if (s.err && state.media) return ['err', `${name}: ${s.err}`];
  if (!s.xr.presenting) return ['wait', `${name} connected — press Enter VR in the headset${more}`];
  const bits = [name, s.xr.mode === 'immersive-ar' ? 'in VR · passthrough ready' : 'in VR'];
  if (s.xr.visible === 'hidden') bits.push('headset is off');
  if (s.fps) bits.push(`${s.fps} fps`);
  if (s.w) bits.push(`${s.w}×${s.h}`);
  if (s.hq) bits.push('compositor layer');
  if (s.blocked) bits.push('audio blocked — press Enter VR again');
  else if (state.media && !state.playback.paused && s.ready < 3) bits.push('buffering…');
  return ['live', bits.join(' · ') + more];
}

let drag = null;
let picking = false;

function setPicking(on) {
  picking = on;
  wrap.classList.toggle('picking', on);
  queueRefresh();
}

function degPerPx() {
  return camera.fov / Math.max(1, wrap.clientHeight);
}

function rotateVideo(dx, dy) {
  const k = degPerPx();
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  const camYaw = Math.atan2(-f.x, -f.z) / DEG;
  const facing = Math.cos((camYaw - state.view.yaw) * DEG) >= 0 ? 1 : -1;
  setMany({
    view: {
      yaw: r2(wrap180(state.view.yaw - dx * k)),
      pitch: r2(clamp(state.view.pitch - dy * k * facing, -90, 90)),
    },
  });
}

function centreOnGaze(withPitch) {
  if (!headFresh()) {
    setMany({ view: { yaw: 0, pitch: 0, roll: 0 } });
    return;
  }
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(headQ);
  const yaw = Math.atan2(-f.x, -f.z) / DEG;
  const pitch = withPitch ? Math.asin(clamp(f.y, -1, 1)) / DEG : 0;
  setMany({ view: { yaw: r2(yaw), pitch: r2(pitch), roll: 0 } });
}

function pickColour(clientX, clientY) {
  vscene.neutral = true;
  vscene.update(0);
  renderer.render(vscene.scene, camera);
  vscene.neutral = false;
  const gl = renderer.getContext();
  const rect = canvas.getBoundingClientRect();
  const x = Math.round(((clientX - rect.left) / rect.width) * canvas.width);
  const y = Math.round((1 - (clientY - rect.top) / rect.height) * canvas.height);
  const n = 5;
  const px = new Uint8Array(n * n * 4);
  gl.readPixels(clamp(x - 2, 0, canvas.width - n), clamp(y - 2, 0, canvas.height - n), n, n, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let i = 0; i < px.length; i += 4) {
    r += px[i];
    g += px[i + 1];
    b += px[i + 2];
    a += px[i + 3];
  }
  if (a < 255) return toast('Click on the picture itself');
  set('pass.color', [r3(clamp(r / a, 0, 1)), r3(clamp(g / a, 0, 1)), r3(clamp(b / a, 0, 1))]);
}

wrap.addEventListener('contextmenu', (e) => e.preventDefault());
wrap.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.chip')) return;
  if (picking) {
    pickColour(e.clientX, e.clientY);
    setPicking(false);
    return;
  }
  const mode = e.button === 2 || e.button === 1 || e.altKey ? 'move' : e.shiftKey ? 'roll' : 'rotate';
  drag = { mode, x: e.clientX, y: e.clientY, id: e.pointerId };
  wrap.setPointerCapture(e.pointerId);
  wrap.classList.add('dragging');
  e.preventDefault();
});
wrap.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (!dx && !dy) return;
  if (drag.mode === 'rotate') rotateVideo(dx, dy);
  else if (drag.mode === 'roll') set('view.roll', r2(wrap180(state.view.roll - dx * degPerPx())));
  else {
    const k = degPerPx() * DEG;
    setMany({ view: { x: r3(clamp(state.view.x + dx * k, -0.9, 0.9)), y: r3(clamp(state.view.y - dy * k, -0.9, 0.9)) } });
  }
});
const endDrag = (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag = null;
  wrap.classList.remove('dragging');
};
wrap.addEventListener('pointerup', endDrag);
wrap.addEventListener('pointercancel', endDrag);
wrap.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const d = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
    if (e.altKey) set('view.z', r3(clamp(state.view.z - d * 0.0006, -0.9, 0.9)));
    else set('view.zoom', r3(clamp(state.view.zoom * Math.exp(-d * (e.ctrlKey ? 0.006 : 0.0012)), 0.3, 6)));
  },
  { passive: false },
);
wrap.addEventListener('dblclick', (e) => {
  if (e.target.closest('.chip')) return;
  centreOnGaze(true);
});

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey) return;
  const k = e.key;
  if (!$('modal').hidden) {
    if (k === 'Escape') $('modal').hidden = true;
    return;
  }
  if (!$('linkModal').hidden) {
    if (k === 'Escape') $('linkModal').hidden = true;
    return;
  }
  const t = e.target instanceof Element ? e.target : null;
  const tag = t?.tagName;
  const type = t?.type;
  const plainInput = tag === 'INPUT' && type !== 'range' && type !== 'checkbox' && type !== 'color';
  if (tag === 'TEXTAREA' || tag === 'SELECT' || plainInput) return; // typing
  if (tag === 'INPUT' && type === 'range' && k.startsWith('Arrow')) return; // arrows nudge the focused slider
  if ((tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'INPUT') && (k === ' ' || k === 'Enter')) return; // activates the focused control
  let handled = true;
  if (k === ' ') togglePlay();
  else if (k === 'ArrowLeft') skip(e.shiftKey ? -30 : -5);
  else if (k === 'ArrowRight') skip(e.shiftKey ? 30 : 5);
  else if (k === 'ArrowUp') setMany({ playback: { volume: r2(clamp(state.playback.volume + 0.05, 0, 1)), muted: false } });
  else if (k === 'ArrowDown') set('playback.volume', r2(clamp(state.playback.volume - 0.05, 0, 1)));
  else if (k === '[') set('playback.rate', r2(clamp(state.playback.rate - 0.25, 0.25, 3)));
  else if (k === ']') set('playback.rate', r2(clamp(state.playback.rate + 0.25, 0.25, 3)));
  else if (k === '+' || k === '=') set('view.zoom', r3(clamp(state.view.zoom * 1.05, 0.3, 6)));
  else if (k === '-' || k === '_') set('view.zoom', r3(clamp(state.view.zoom / 1.05, 0.3, 6)));
  else if (k === '0') setMany({ view: clone(DEFAULT_STATE.view) });
  else if (k === 'm' || k === 'M') set('playback.muted', !state.playback.muted);
  else if (k === 'l' || k === 'L') set('playback.loop', !state.playback.loop);
  else if (k === 'g' || k === 'G') set('render.grid', !state.render.grid);
  else if (k === 'p' || k === 'P') set('pass.on', !state.pass.on);
  else if (k === 'r' || k === 'R') centreOnGaze(false);
  else if (k === 'Escape' && picking) setPicking(false);
  else handled = false;
  if (handled) e.preventDefault();
});

let last = performance.now();
let lastSlow = 0;
let lastFollow = 0;
let lastReport = 0;

function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;

  previewCtl.tick();
  const c = clock();

  if (c.src === 'headset' && now - lastFollow > 500) {
    lastFollow = now;
    previewCtl.follow(c.time);
  }
  if (!viewers.length && now - lastReport > 500) {
    lastReport = now;
    sync.send({ t: 'status', s: previewCtl.status() });
  }

  camera.quaternion.slerp(local.follow && headFresh() ? headQ : IDENTITY, 1 - Math.exp(-dt / 0.07));
  vscene.update(dt);
  renderer.render(vscene.scene, camera);

  const dur = c.dur || 0;
  if (now > seekingUntil) {
    seek.max = dur > 0 ? dur : 1;
    seek.value = c.time;
  }
  $('tCur').textContent = fmtTime(now > seekingUntil ? c.time : Number(seek.value));
  $('tDur').textContent = fmtTime(dur);
  $('playBtn').textContent = state.media && !state.playback.paused ? '❚❚' : '▶';
  const ab = state.playback.ab;
  const abEl = $('abRange');
  if (dur > 0 && ab.b > ab.a) {
    abEl.hidden = false;
    abEl.style.left = `${(ab.a / dur) * 100}%`;
    abEl.style.width = `${((ab.b - ab.a) / dur) * 100}%`;
    abEl.style.opacity = ab.on ? 1 : 0.35;
  } else abEl.hidden = true;
  $('buffered').style.width = dur > 0 && c.s?.buffered ? `${clamp((c.s.buffered / dur) * 100, 0, 100)}%` : '0';

  if (now - lastSlow > 250) {
    lastSlow = now;
    slowUpdate(c);
  }
}

function slowUpdate(c) {
  const [cls, text] = headsetSummary();
  $('headset').className = `pill ${cls}`;
  $('headsetText').textContent = text;

  const pv = primary();
  const res = vscene.info.has ? vscene.info : pv?.status?.w ? { w: pv.status.w, h: pv.status.h, stereo: state.projection.stereo } : null;
  $('fmtChip').textContent = state.media ? `${describeProjection({ ...state.projection, stereo: vscene.info.has ? vscene.info.stereo : state.projection.stereo })}${res ? ` · ${res.w}×${res.h}` : ''}` : '';

  const np = $('nowPlaying');
  if (state.media) {
    const bits = [el('b', { text: state.media.name })];
    const pErr = previewCtl.status().err;
    const hErr = pv?.status?.mediaId === state.media.id ? pv.status.err : null;
    if (hErr) bits.push(el('span', { class: 'bad', text: ` · Headset: ${hErr}` }));
    else if (pErr && local.livePreview) bits.push(el('span', { text: ' · this browser cannot decode the file for the preview (the headset is not affected)' }));
    if (state.media.via) bits.push(el('span', { text: state.media.via === 'rd' ? ' · via Real-Debrid' : ' · from a link' }));
    if (!pv) bits.push(el('span', { text: ' · playing in the preview only — no headset connected' }));
    np.replaceChildren(...bits);
  } else np.textContent = '';

  const note = $('previewNote');
  if (!state.media) {
    const url = info.viewerUrls?.[0];
    note.replaceChildren(
      el(
        'div',
        {},
        el('b', { text: lib.items?.length || lib.links?.length ? 'Pick a video on the left.' : 'Add a video folder on the left, or paste a link (Ctrl+V), to begin.' }),
        el('br'),
        ...(pv || !url ? [] : ['In the headset, open ', el('code', { text: url }), ' in the browser and press Enter VR.']),
      ),
    );
    note.hidden = false;
  } else note.hidden = true;

  queueRefresh();
}

buildPanels();
refreshAll();
loadLibrary();
fetch('/api/info')
  .then((r) => r.json())
  .then((j) => {
    info = j;
    $('aboutVersion').textContent = j.version ?? '';
    $('urlBtn').textContent = j.viewerUrls?.[0] ? `Headset address: ${j.viewerUrls[0]}` : 'No network address found';
    queueRefresh();
  })
  .catch(() => {});
fetch('/api/presets')
  .then((r) => r.json())
  .then((j) => {
    presets = j.presets ?? {};
    queueRefresh();
  })
  .catch(() => {});
requestAnimationFrame(frame);
