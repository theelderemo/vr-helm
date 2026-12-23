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

import { THREE, VideoScene, canUseMediaLayer } from '/shared/scene.js';
import { Sync } from '/shared/sync.js';
import { MediaController } from '/shared/player.js';
import { DEFAULT_STATE, clone, deepMerge, describeProjection, fmtTime } from '/shared/state.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const DEG = Math.PI / 180;

const state = clone(DEFAULT_STATE);
const video = $('video');
const controller = new MediaController(video, { audio: true });
const vscene = new VideoScene(video);
vscene.setState(state);

const canvas = $('canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true, powerPreference: 'high-performance' });
renderer.setClearColor(0x000000, 0);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local');

const camera = new THREE.PerspectiveCamera(80, 16 / 9, 0.05, 100);
camera.layers.enable(1);

function deviceName() {
  const ua = navigator.userAgent;
  const m = /(Quest 3S|Quest 3|Quest Pro|Quest 2|Quest|Pico[^;)]*)/i.exec(ua);
  if (m) return m[1];
  if (/Android/i.test(ua)) return 'Android browser';
  return navigator.platform || 'Browser';
}

let gotState = false;
const sync = new Sync({
  role: 'viewer',
  name: deviceName(),
  onOpen: () => setLink(true),
  onClose: () => setLink(false),
  onMessage: (msg) => {
    if (msg.t === 'state') {
      for (const k of Object.keys(msg.state)) state[k] = msg.state[k];
      gotState = true;
      controller.apply(state, { pos: msg.pos });
      applyRenderSettings();
    } else if (msg.t === 'patch') {
      deepMerge(state, msg.patch);
      controller.apply(state);
      applyRenderSettings();
    }
  },
});

controller.onEnded = () => sync.send({ t: 'event', e: 'ended' });
controller.onChange = () => sendStatus(true);

function setLink(up) {
  const el = $('link');
  el.textContent = up ? 'Connected to the PC' : 'Lost the PC — reconnecting…';
  el.className = up ? 'ok' : 'warn';
}

let session = null;
let xrMode = null;
let xrProblem = '';

async function detectXR() {
  const btn = $('enter');
  if (!window.isSecureContext) {
    xrProblem = 'This page is not a secure context, so the browser hides WebXR. Open the https:// address shown on the PC and accept the certificate warning.';
  } else if (!navigator.xr) {
    xrProblem = 'This browser has no WebXR. Use the Meta Quest Browser on the headset.';
  } else {
    const want = new URLSearchParams(location.search).get('mode');
    const ar = await navigator.xr.isSessionSupported('immersive-ar').catch(() => false);
    const vr = await navigator.xr.isSessionSupported('immersive-vr').catch(() => false);
    xrMode = ar && want !== 'vr' ? 'immersive-ar' : vr ? 'immersive-vr' : null;
    if (!xrMode) xrProblem = 'No headset session is available in this browser.';
  }
  btn.disabled = !xrMode;
  const el = $('xr');
  el.textContent = xrMode ? (xrMode === 'immersive-ar' ? 'Passthrough available' : 'VR only (no passthrough on this device)') : xrProblem;
  el.className = xrMode ? '' : 'bad';
  sendStatus(true);
}

async function enterXR() {
  if (session || !xrMode) return;
  controller.userGesture();
  try {
    renderer.xr.setFramebufferScaleFactor(clamp(state.render.scale, 0.5, 2));
    const s = await navigator.xr.requestSession(xrMode, { optionalFeatures: ['layers'] });
    session = s;
    s.addEventListener('end', onSessionEnd);
    s.addEventListener('visibilitychange', () => {
      if (s.visibilityState === 'hidden') sync.send({ t: 'event', e: 'left' });
      sendStatus(true);
    });
    await renderer.xr.setSession(s);
    applyRenderSettings();
    layersOk = typeof XRMediaBinding !== 'undefined';
    $('enter').textContent = 'In VR';
    $('enter').disabled = true;
    sendStatus(true);
  } catch (e) {
    session = null;
    const el = $('xr');
    el.textContent = `Could not start the session: ${e.message || e.name}`;
    el.className = 'bad';
  }
}

function onSessionEnd() {
  session = null;
  mediaLayer = null;
  mediaBinding = null;
  layerSig = '';
  vscene.hole = false;
  $('enter').textContent = 'Enter VR';
  $('enter').disabled = !xrMode;
  sync.send({ t: 'event', e: 'left' });
  sendStatus(true);
  resize();
}

function applyRenderSettings() {
  if (renderer.xr.isPresenting) {
    try {
      renderer.xr.setFoveation(clamp(state.render.foveation, 0, 1));
    } catch {
      /* not supported on this layer type */
    }
  }
}

$('enter').addEventListener('click', enterXR);
navigator.xr?.addEventListener?.('sessiongranted', enterXR);

let layersOk = false;
let mediaBinding = null;
let mediaLayer = null;
let layerSig = '';
let layerError = '';
const lastQ = new THREE.Quaternion();

function baseLayerIsProjection() {
  const base = renderer.xr.getBaseLayer();
  return typeof XRProjectionLayer !== 'undefined' && base instanceof XRProjectionLayer;
}

function destroyMediaLayer() {
  if (!mediaLayer) return;
  try {
    session?.updateRenderState({ layers: [renderer.xr.getBaseLayer()] });
    mediaLayer.destroy?.();
  } catch {
    /* session is going away */
  }
  mediaLayer = null;
}

function updateMediaLayer() {
  const want = !!session && layersOk && canUseMediaLayer(state, vscene.info) && baseLayerIsProjection();
  const info = vscene.info;
  const sig = want ? [state.media.id, info.w, info.h, info.stereo, state.projection.fov].join('|') : '';
  if (sig !== layerSig) {
    destroyMediaLayer();
    layerSig = sig;
    if (want) {
      try {
        mediaBinding ??= new XRMediaBinding(session);
        const q = vscene.orientation;
        mediaLayer = mediaBinding.createEquirectLayer(video, {
          space: renderer.xr.getReferenceSpace(),
          layout: info.stereo === 'sbs' ? 'stereo-left-right' : info.stereo === 'tb' ? 'stereo-top-bottom' : 'mono',
          centralHorizontalAngle: clamp(state.projection.fov, 60, 360) * DEG,
          upperVerticalAngle: Math.PI / 2,
          lowerVerticalAngle: -Math.PI / 2,
          radius: 0,
          transform: new XRRigidTransform({}, { x: q.x, y: q.y, z: q.z, w: q.w }),
        });
        lastQ.copy(q);
        session.updateRenderState({ layers: [mediaLayer, renderer.xr.getBaseLayer()] });
        layerError = '';
      } catch (e) {
        mediaLayer = null;
        layersOk = false;
        layerError = e.message || String(e);
      }
    }
  }
  if (mediaLayer) {
    const q = vscene.orientation;
    if (Math.abs(q.dot(lastQ)) < 0.9999999) {
      lastQ.copy(q);
      try {
        mediaLayer.transform = new XRRigidTransform({}, { x: q.x, y: q.y, z: q.z, w: q.w });
      } catch {
        /* keep the previous transform */
      }
    }
  }
  vscene.hole = !!mediaLayer;
}

let last = performance.now();
let frames = 0;
let fps = 0;
let fpsAt = last;
let lastStatus = 0;
let lastPose = 0;

function sendStatus(force = false) {
  const now = performance.now();
  if (!force && now - lastStatus < 200) return;
  lastStatus = now;
  sync.send({
    t: 'status',
    s: {
      ...controller.status(),
      fps,
      hq: !!mediaLayer,
      hqError: layerError,
      xr: {
        supported: !!xrMode,
        mode: xrMode,
        problem: xrProblem,
        presenting: !!session,
        blend: session?.environmentBlendMode ?? null,
        visible: session?.visibilityState ?? null,
      },
    },
  });
}

renderer.setAnimationLoop((_t, frame) => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  controller.tick();
  if (renderer.xr.isPresenting) updateMediaLayer();
  vscene.update(dt);
  renderer.render(vscene.scene, camera);
  frames++;
  if (now - fpsAt >= 1000) {
    fps = Math.round((frames * 1000) / (now - fpsAt));
    frames = 0;
    fpsAt = now;
  }
  if (frame && session && now - lastPose > 50) {
    const pose = frame.getViewerPose(renderer.xr.getReferenceSpace());
    if (pose) {
      const o = pose.transform.orientation;
      sync.send({ t: 'pose', q: [o.x, o.y, o.z, o.w] });
      lastPose = now;
    }
  }
  sendStatus();
});

setInterval(() => {
  controller.tick();
  sendStatus();
  const now = $('now');
  if (state.media) {
    const st = controller.status();
    now.innerHTML = '';
    const b = document.createElement('b');
    b.textContent = state.media.name;
    now.append(b, ` · ${describeProjection({ ...state.projection, stereo: vscene.info.stereo })} · ${fmtTime(st.time)} / ${fmtTime(st.dur)}${st.err ? ` · ${st.err}` : ''}`);
  } else {
    now.textContent = gotState ? 'No video loaded yet — pick one on the PC' : '';
  }
}, 250);

function resize() {
  if (renderer.xr.isPresenting) return;
  const box = $('monitor').getBoundingClientRect();
  const w = Math.max(2, Math.round(box.width));
  const h = Math.max(2, Math.round(box.height));
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();
detectXR();
