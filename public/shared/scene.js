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

import * as THREE from 'three';
import { resolveStereo } from './state.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec3 p = mat3(viewMatrix) * position;
  gl_Position = projectionMatrix * vec4(p * 10.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform float uHasVideo;
uniform mat3 uRot;          // world direction -> video direction (per eye)
uniform int uProj;          // 0 flat, 1 equirect, 2 fisheye, 3 equi-angular cubemap
uniform float uFov;         // radians
uniform float uFlatAspect;  // width / height of one eye image
uniform vec2 uFishScale;    // fisheye circle size inside the eye image
uniform float uLens;
uniform float uZoom;
uniform vec3 uShift;        // picture moved right / up / closer
uniform vec4 uEyeRect;      // this eye's part of the frame: xy offset, zw size
uniform vec2 uTexel;
uniform float uAlphaIdx;    // packed alpha: 0 = centre disc, 1 = corner disc
uniform int uKey;           // 0 none, 1 chroma key, 2 packed alpha
uniform vec3 uKeyColor;
uniform float uSimilarity;
uniform float uSmoothness;
uniform float uSpill;
uniform float uOpacity;
uniform float uFeather;
uniform float uWindow;      // radians, 0 = off
uniform float uBgAlpha;     // opacity of the black surround (1 = full VR)
uniform float uBrightness;
uniform float uContrast;
uniform float uSaturation;
uniform float uGamma;
uniform float uHue;
uniform float uTemp;
uniform float uSharpen;
uniform float uGrid;
uniform float uHole;        // 1 = leave a hole for a compositor video layer
varying vec3 vDir;

const float PI = 3.141592653589793;

vec2 chroma(vec3 c) {
  return vec2(dot(c, vec3(-0.168736, -0.331264, 0.5)), dot(c, vec3(0.5, -0.418688, -0.081312)));
}

vec3 fetch(vec2 t) {
  vec2 lo = uEyeRect.xy + 0.5 * uTexel;
  vec2 hi = uEyeRect.xy + uEyeRect.zw - 0.5 * uTexel;
  return texture2D(uMap, clamp(t, lo, hi)).rgb;
}

float edgeMask(float e) {
  return uFeather > 0.0005 ? smoothstep(0.0, uFeather, e) : step(0.0, e);
}

vec3 hueRotate(vec3 c, float a) {
  const mat3 toYiq = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  const mat3 toRgb = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYiq * c;
  float cs = cos(a);
  float sn = sin(a);
  yiq.yz = vec2(yiq.y * cs - yiq.z * sn, yiq.y * sn + yiq.z * cs);
  return toRgb * yiq;
}

float gridLine(float x, float stepv, float w) {
  float f = abs(fract(x / stepv + 0.5) - 0.5) * stepv;
  return 1.0 - smoothstep(w * 0.5, w, f);
}

void main() {
  vec3 dv = uRot * normalize(vDir);
  vec3 d = dv;
  vec2 uv = vec2(0.5);
  float mask = 0.0;

  if (uProj == 0) {
    // Flat screen: rectilinear, angular width uFov at zoom 1.
    float zf = -d.z;
    if (zf > 0.0001) {
      vec2 p = d.xy / zf - uShift.xy;
      float halfW = tan(uFov * 0.5) * uZoom * max(0.05, 1.0 + uShift.z);
      uv = vec2(p.x, p.y * uFlatAspect) / (2.0 * halfW) + 0.5;
      vec2 e = min(uv, 1.0 - uv);
      mask = edgeMask(2.0 * min(e.x, e.y));
    }
  } else {
    // Move the eye inside the unit dome (height / shift / depth).
    vec3 o = -uShift;
    float oo = dot(o, o);
    if (oo > 0.0000001) {
      float b = dot(o, d);
      float t = -b + sqrt(max(b * b - oo + 1.0, 0.0));
      d = normalize(o + t * d);
    }
    // Zoom: scale the angle from the video's forward axis.
    float theta = acos(clamp(-d.z, -1.0, 1.0));
    float sxy = length(d.xy);
    vec2 n = sxy > 0.000001 ? d.xy / sxy : vec2(1.0, 0.0);
    float th = theta / uZoom;
    if (th < PI) {
      d = vec3(sin(th) * n, -cos(th));
      if (uProj == 1) {
        float lon = atan(d.x, -d.z);
        float lat = asin(clamp(d.y, -1.0, 1.0));
        uv = vec2(lon / uFov + 0.5, lat / PI + 0.5);
        if (uv.x >= 0.0 && uv.x <= 1.0) {
          mask = uFov < 2.0 * PI - 0.02 ? edgeMask(2.0 * min(uv.x, 1.0 - uv.x)) : 1.0;
        }
      } else if (uProj == 3) {
        // Equi-angular cubemap in YouTube's layout: left | front | right over
        // down | back | up, the lower row turned a quarter. Inside a face equal steps are
        // equal angles (not equal tangents). Checked against ffmpeg's v360 "eac" filter.
        vec3 c = vec3(d.x, -d.y, -d.z); // x right, y down, z forward
        vec3 ac = abs(c);
        vec2 f;
        vec2 cell;
        if (ac.z >= ac.x && ac.z >= ac.y) {
          if (c.z > 0.0) { f = c.xy / ac.z; cell = vec2(1.0, 0.0); }
          else { f = vec2(-c.y, -c.x) / ac.z; cell = vec2(1.0, 1.0); }
        } else if (ac.x >= ac.y) {
          if (c.x < 0.0) { f = vec2(c.z, c.y) / ac.x; cell = vec2(0.0, 0.0); }
          else { f = vec2(-c.z, c.y) / ac.x; cell = vec2(2.0, 0.0); }
        } else {
          if (c.y > 0.0) { f = vec2(-c.z, -c.x) / ac.y; cell = vec2(0.0, 1.0); }
          else { f = vec2(c.z, -c.x) / ac.y; cell = vec2(2.0, 1.0); }
        }
        vec2 l = atan(f) * (2.0 / PI) + 0.5;
        vec2 pad = 2.0 * uTexel / uEyeRect.zw; // 2-pixel border around each row of faces
        uv = vec2(pad.x + (cell.x + l.x) / 3.0 * (1.0 - 2.0 * pad.x), 1.0 - (0.5 * cell.y + pad.y + l.y * (0.5 - 2.0 * pad.y)));
        mask = 1.0;
      } else {
        float r = th / (uFov * 0.5);
        if (r <= 1.0) {
          mask = edgeMask(1.0 - r);
          r *= 1.0 + uLens * (1.0 - r * r);
          uv = 0.5 + 0.5 * r * n * uFishScale;
        }
      }
      if (uWindow > 0.0) {
        float soft = max(uFeather * 2.0, 0.01) * uWindow;
        mask *= 1.0 - smoothstep(uWindow - soft, uWindow, theta);
      }
    }
  }

  mask *= uHasVideo;
  vec3 col = vec3(0.0);
  float keyA = 1.0;

  if (mask > 0.0 && uHole < 0.5) {
    vec2 t = uEyeRect.xy + uv * uEyeRect.zw;
    col = fetch(t);

    if (uSharpen > 0.0) {
      vec3 blur = fetch(t + vec2(uTexel.x, 0.0)) + fetch(t - vec2(uTexel.x, 0.0)) + fetch(t + vec2(0.0, uTexel.y)) + fetch(t - vec2(0.0, uTexel.y));
      col = clamp(col + (col - 0.25 * blur) * uSharpen, 0.0, 1.0);
    }

    if (uKey == 1) {
      float dist = distance(chroma(col), chroma(uKeyColor));
      keyA = smoothstep(uSimilarity, uSimilarity + max(uSmoothness, 0.0001), dist);
      if (uSpill > 0.0) {
        float sv = clamp((dist - uSimilarity) / uSpill, 0.0, 1.0);
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(vec3(luma), col, sv * sqrt(sv));
      }
    } else if (uKey == 2) {
      // DeoVR-style packed alpha: each eye's matte is stored at 40 % size, red channel,
      // wrapped around the frame edges (left eye: top/bottom centre, right eye: the corners).
      vec2 a = (uv - 0.5) * vec2(0.2, 0.4);
      vec2 at = vec2(uAlphaIdx < 0.5 ? 0.5 + a.x : fract(a.x + 1.0), fract(a.y + 1.0));
      keyA = clamp((texture2D(uMap, at).r - 0.08) * 1.2, 0.0, 1.0);
    }

    col = (col - 0.5) * uContrast + 0.5 + uBrightness;
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, uSaturation);
    if (uHue != 0.0) col = hueRotate(col, uHue);
    col.r *= 1.0 + uTemp * 0.25;
    col.b *= 1.0 - uTemp * 0.25;
    col = pow(clamp(col, 0.0, 1.0), vec3(1.0 / uGamma));
  }

  // Premultiplied output over a black surround whose opacity is uBgAlpha.
  float a = uHole > 0.5 ? 0.0 : mask * keyA * uOpacity;
  float covered = uHole > 0.5 ? mask : a;
  vec3 rgb = col * a;
  float outA = a + (1.0 - covered) * uBgAlpha;

  if (uGrid > 0.0) {
    float lon = atan(dv.x, -dv.z);
    float lat = asin(clamp(dv.y, -1.0, 1.0));
    float cl = max(cos(lat), 0.05);
    float fade = smoothstep(0.05, 0.25, cl);
    float st = PI / 12.0;
    float g = max(gridLine(lon, st, 0.005 / cl) * fade, gridLine(lat, st, 0.005));
    float major = max(gridLine(lon, PI * 0.5, 0.009 / cl) * fade, 1.0 - smoothstep(0.0045, 0.009, abs(lat)));
    float fwd = acos(clamp(-dv.z, -1.0, 1.0));
    float ring = 1.0 - smoothstep(0.004, 0.009, abs(fwd - 0.045));
    float hi = max(major, ring);
    vec3 gc = mix(vec3(0.44, 0.75, 0.78), vec3(0.984, 0.886, 0.655), hi); // theme: ring (lightened) and primary
    float ga = max(g * 0.38, hi * 0.8) * uGrid;
    rgb = rgb * (1.0 - ga) + gc * ga;
    outA = outA + (1.0 - outA) * ga;
  }

  gl_FragColor = vec4(rgb, outA);
}
`;

class LiveVideoTexture extends THREE.VideoTexture {
  constructor(video) {
    super(video);
    this.colorSpace = THREE.NoColorSpace; 
    this.generateMipmaps = false;
    this.minFilter = THREE.LinearFilter;
    this.magFilter = THREE.LinearFilter;
    this._lastFrameCb = 0;
    this._lastTime = -1;
    if ('requestVideoFrameCallback' in video) {
      const onFrame = () => {
        this._lastFrameCb = performance.now();
        this._lastTime = video.currentTime;
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
    }
  }

  update() {
    const v = this.image;
    if (v.readyState < 2) return;
    if (!('requestVideoFrameCallback' in v)) {
      this.needsUpdate = true;
      return;
    }
    if (performance.now() - this._lastFrameCb > 250 && v.currentTime !== this._lastTime) {
      this._lastTime = v.currentTime;
      this.needsUpdate = true;
    }
  }
}

export class VideoScene {
  constructor(video, { preview = false } = {}) {
    this.video = video;
    this.preview = preview;
    this.state = null;
    this.texture = new LiveVideoTexture(video);
    this.scene = new THREE.Scene();

    const u = (value) => ({ value });
    this.shared = {
      uMap: u(this.texture),
      uHasVideo: u(0),
      uProj: u(0),
      uFov: u(Math.PI / 2),
      uFlatAspect: u(16 / 9),
      uFishScale: u(new THREE.Vector2(1, 1)),
      uLens: u(0),
      uZoom: u(1),
      uShift: u(new THREE.Vector3()),
      uTexel: u(new THREE.Vector2(1 / 1920, 1 / 1080)),
      uKey: u(0),
      uKeyColor: u(new THREE.Vector3(0, 1, 0)),
      uSimilarity: u(0.25),
      uSmoothness: u(0.08),
      uSpill: u(0.15),
      uOpacity: u(1),
      uFeather: u(0.02),
      uWindow: u(0),
      uBgAlpha: u(1),
      uBrightness: u(0),
      uContrast: u(1),
      uSaturation: u(1),
      uGamma: u(1),
      uHue: u(0),
      uTemp: u(0),
      uSharpen: u(0),
      uGrid: u(0),
      uHole: u(0),
    };

    const geometry = new THREE.BoxGeometry(2, 2, 2);
    const make = (layer) => {
      const material = new THREE.ShaderMaterial({
        uniforms: {
          ...this.shared,
          uRot: u(new THREE.Matrix3()),
          uEyeRect: u(new THREE.Vector4(0, 0, 1, 1)),
          uAlphaIdx: u(0),
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
        side: THREE.BackSide,
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.layers.set(layer);
      this.scene.add(mesh);
      return mesh;
    };
    this.meshL = make(1);
    this.meshR = make(2);

    this.q = new THREE.Quaternion();
    this.zoom = 1;
    this.shift = new THREE.Vector3();
    this.snap = true;
    this.lastMedia = null;

    this.neutral = false;
    this.forceGrid = 0;
    this.hole = false;

    this.info = { has: false, stereo: 'mono', w: 0, h: 0 };

    this._qT = new THREE.Quaternion();
    this._e = new THREE.Euler();
    this._base = new THREE.Matrix4();
    this._adj = new THREE.Matrix4();
    this._m = new THREE.Matrix4();
    this._v = new THREE.Vector3();
  }

  setState(state) {
    this.state = state;
  }

  get orientation() {
    return this.q;
  }

  update(dt) {
    const s = this.state;
    if (!s) return;
    const P = s.projection;
    const V = s.view;
    const I = s.image;
    const X = s.pass;
    const R = s.render;
    const U = this.shared;
    const v = this.video;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const has = !!s.media && vw > 0 && vh > 0 && v.readyState >= 2;

    const mediaId = s.media ? s.media.id : null;
    if (mediaId !== this.lastMedia) {
      this.lastMedia = mediaId;
      this.snap = true;
    }

    // --- smoothing -------------------------------------------------------
    this._e.set(V.pitch * DEG, V.yaw * DEG, V.roll * DEG, 'YXZ');
    this._qT.setFromEuler(this._e);
    const tau = this.preview ? 0 : R.smooth;
    const k = this.snap || !(tau > 0) ? 1 : 1 - Math.exp(-Math.max(dt, 0.001) / tau);
    this.snap = false;
    this.q.slerp(this._qT, k);
    this.zoom += (V.zoom - this.zoom) * k;
    this.shift.lerp(this._v.set(V.x, V.y, V.z), k);

    // --- stereo layout ---------------------------------------------------
    const stereo = resolveStereo(P, vw, vh);
    const A = stereo === 'sbs' ? [0, 0, 0.5, 1] : stereo === 'tb' ? [0, 0.5, 1, 0.5] : [0, 0, 1, 1];
    const B = stereo === 'sbs' ? [0.5, 0, 0.5, 1] : stereo === 'tb' ? [0, 0, 1, 0.5] : [0, 0, 1, 1];
    const left = P.swap ? B : A;
    const right = P.mono ? left : P.swap ? A : B;
    const ew = Math.max(1, vw * left[2]);
    const eh = Math.max(1, vh * left[3]);
    const eyeAspect = ew / eh;

    // --- per eye uniforms ------------------------------------------------
    this._base.makeRotationFromQuaternion(this.q).transpose();
    const eye = (mesh, rect, sign) => {
      const mu = mesh.material.uniforms;
      this._e.set(sign * V.stereoV * 0.5 * DEG, sign * V.stereoH * 0.5 * DEG, 0, 'YXZ');
      this._adj.makeRotationFromEuler(this._e);
      this._m.multiplyMatrices(this._adj, this._base);
      mu.uRot.value.setFromMatrix4(this._m);
      mu.uEyeRect.value.set(rect[0], rect[1], rect[2], rect[3]);
      mu.uAlphaIdx.value = rect === A ? 0 : 1;
    };
    eye(this.meshL, left, 1);
    eye(this.meshR, right, P.mono ? 1 : -1);

    // --- projection ------------------------------------------------------
    if (P.type === 'flat') {
      U.uProj.value = 0;
      U.uFov.value = clamp(P.fov, 10, 170) * DEG;
      let aspect = eyeAspect;
      if (typeof P.aspect === 'number' && P.aspect > 0.1) aspect = P.aspect;
      else if (stereo === 'sbs' && eyeAspect < 1.2) aspect = eyeAspect * 2; // half-width SBS
      else if (stereo === 'tb' && eyeAspect > 3) aspect = eyeAspect / 2; // half-height TB
      U.uFlatAspect.value = aspect;
    } else if (P.type === 'fisheye') {
      U.uProj.value = 2;
      U.uFov.value = clamp(P.fov, 60, 280) * DEG;
      if (eyeAspect >= 1) U.uFishScale.value.set(1 / eyeAspect, 1);
      else U.uFishScale.value.set(1, eyeAspect);
    } else if (P.type === 'eac') {
      U.uProj.value = 3;
      U.uFov.value = 2 * Math.PI;
    } else {
      U.uProj.value = 1;
      U.uFov.value = clamp(P.fov, 60, 360) * DEG;
    }
    U.uLens.value = clamp(P.lens, -0.45, 0.45);
    U.uZoom.value = clamp(this.zoom, 0.05, 20);
    U.uShift.value.copy(this.shift);
    U.uTexel.value.set(1 / Math.max(1, vw), 1 / Math.max(1, vh));
    U.uHasVideo.value = has ? 1 : 0;

    // --- keying / passthrough -------------------------------------------
    const neutral = this.neutral;
    U.uKey.value = neutral ? 0 : X.key === 'chroma' ? 1 : X.key === 'alpha' ? 2 : 0;
    U.uKeyColor.value.set(X.color[0], X.color[1], X.color[2]);
    U.uSimilarity.value = X.similarity;
    U.uSmoothness.value = X.smoothness;
    U.uSpill.value = X.spill;
    U.uOpacity.value = neutral ? 1 : clamp(X.opacity, 0, 1);
    U.uFeather.value = clamp(X.feather, 0, 1);
    U.uWindow.value = Math.max(0, X.window) * DEG;
    U.uBgAlpha.value = X.on ? clamp(X.dim, 0, 1) : 1;

    // --- picture ---------------------------------------------------------
    U.uBrightness.value = neutral ? 0 : I.brightness;
    U.uContrast.value = neutral ? 1 : I.contrast;
    U.uSaturation.value = neutral ? 1 : I.saturation;
    U.uGamma.value = neutral ? 1 : clamp(I.gamma, 0.1, 5);
    U.uHue.value = neutral ? 0 : I.hue * DEG;
    U.uTemp.value = neutral ? 0 : I.temperature;
    U.uSharpen.value = neutral ? 0 : Math.max(0, I.sharpen);

    U.uGrid.value = Math.max(R.grid ? 1 : 0, this.forceGrid, this.preview && !has ? 1 : 0);
    U.uHole.value = this.hole ? 1 : 0;

    this.info.has = has;
    this.info.stereo = stereo;
    this.info.w = vw;
    this.info.h = vh;
  }
}

export function canUseMediaLayer(state, info) {
  const P = state.projection;
  const V = state.view;
  const I = state.image;
  const X = state.pass;
  const near = (a, b) => Math.abs(a - b) < 0.0005;
  return (
    state.render.hq &&
    info.has &&
    P.type === 'equirect' &&
    !P.swap &&
    !P.mono &&
    X.key === 'none' &&
    near(X.opacity, 1) &&
    !(X.window > 0) &&
    near(V.zoom, 1) &&
    near(V.x, 0) && near(V.y, 0) && near(V.z, 0) &&
    near(V.stereoH, 0) && near(V.stereoV, 0) &&
    near(I.brightness, 0) && near(I.contrast, 1) && near(I.saturation, 1) && near(I.gamma, 1) &&
    near(I.hue, 0) && near(I.temperature, 0) && near(I.sharpen, 0)
  );
}

export { THREE };
