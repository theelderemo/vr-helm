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

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const MEDIA_ERRORS = {
  1: 'Loading was aborted',
  2: 'Network error while streaming',
  3: 'The video could not be decoded',
  4: 'This browser cannot play this format / codec',
};

export class MediaController {
  constructor(video, { audio = true } = {}) {
    this.video = video;
    this.audio = audio;
    this.state = null;
    this.mediaId = null;
    this.seekSeq = -1;
    this.startAt = 0;
    this.blocked = false;
    this.playPending = false;
    this.lastTry = 0;
    this.onEnded = null;
    this.onChange = null;

    video.addEventListener('loadedmetadata', () => {
      const start = this.startAt;
      this.startAt = 0;
      if (start > 0.5 && !(Number.isFinite(video.duration) && start > video.duration - 2)) this.seekTo(start);
      this.onChange?.();
    });
    video.addEventListener('ended', () => this.onEnded?.());
    for (const ev of ['error', 'playing', 'pause', 'waiting', 'seeked']) video.addEventListener(ev, () => this.onChange?.());
  }

  apply(state, { pos } = {}) {
    this.state = state;
    const v = this.video;
    const pb = state.playback;
    const m = state.media;
    const id = m ? m.id : null;

    if (id !== this.mediaId) {
      this.mediaId = id;
      this.seekSeq = pb.seek.seq;
      this.blocked = false;
      if (m) {
        const start = Number.isFinite(pos) ? pos : pb.seek.time;
        this.startAt = start > 0.5 ? start : 0; // applied once the duration is known
        v.src = m.url;
        v.load();
      } else {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    } else if (pb.seek.seq !== this.seekSeq) {
      this.seekSeq = pb.seek.seq;
      this.seekTo(pb.seek.time);
    }

    const rate = clamp(pb.rate, 0.1, 4);
    if (v.playbackRate !== rate) {
      try {
        v.playbackRate = rate;
      } catch {
        /* unsupported rate */
      }
    }
    if (this.audio) {
      v.volume = clamp(pb.volume, 0, 1);
      v.muted = !!pb.muted;
    } else {
      v.muted = true;
    }
    v.loop = !!pb.loop && !pb.ab.on;
    this.syncPlay(true);
  }

  seekTo(t) {
    const v = this.video;
    if (v.readyState === 0) {
      this.startAt = Math.max(0, t); 
      return;
    }
    try {
      v.currentTime = Math.max(0, t);
    } catch {
      /* ignore */
    }
  }

  syncPlay(force = false) {
    const v = this.video;
    const s = this.state;
    if (!s) return;
    const want = !!s.media && !s.playback.paused;
    if (want) {
      if (!v.paused || v.ended || this.playPending) return;
      const now = performance.now();
      if (!force && now - this.lastTry < (this.blocked ? 2000 : 300)) return;
      this.lastTry = now;
      this.playPending = true;
      v.play().then(
        () => {
          this.blocked = false;
        },
        (e) => {
          if (e && e.name === 'NotAllowedError') this.blocked = true;
        },
      ).finally(() => {
        this.playPending = false;
        if (this.state && (this.state.playback.paused || !this.state.media) && !v.paused) v.pause();
        this.onChange?.();
      });
    } else if (!v.paused) {
      v.pause();
    }
  }

  userGesture() {
    this.blocked = false;
    this.lastTry = 0;
    const v = this.video;
    if (this.state?.media && !this.state.playback.paused) {
      this.syncPlay(true);
    } else if (v.src) {
      const wasMuted = v.muted;
      v.muted = true;
      v.play().then(() => {
        if (!this.state || this.state.playback.paused) v.pause();
        v.muted = this.audio ? !!this.state?.playback.muted : wasMuted;
      }, () => {
        v.muted = this.audio ? !!this.state?.playback.muted : wasMuted;
      });
    }
  }

  tick() {
    const s = this.state;
    if (!s || !s.media) return;
    const v = this.video;
    const ab = s.playback.ab;
    if (ab.on && ab.b > ab.a + 0.2 && !v.seeking && v.currentTime >= ab.b) this.seekTo(ab.a);
    this.syncPlay();
  }

  follow(time) {
    const v = this.video;
    if (!Number.isFinite(time) || v.readyState < 1 || v.seeking) return;
    if (Math.abs(v.currentTime - time) > 0.6) this.seekTo(time);
  }

  status() {
    const v = this.video;
    let buffered = 0;
    try {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime) buffered = v.buffered.end(i);
      }
    } catch {
      /* ignore */
    }
    return {
      mediaId: this.mediaId,
      time: v.currentTime || 0,
      dur: Number.isFinite(v.duration) ? v.duration : 0,
      paused: v.paused,
      ended: v.ended,
      seeking: v.seeking,
      ready: v.readyState,
      buffered,
      w: v.videoWidth,
      h: v.videoHeight,
      blocked: this.blocked,
      err: v.error ? MEDIA_ERRORS[v.error.code] ?? 'Playback error' : null,
    };
  }
}
