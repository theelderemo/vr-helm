# VR Helm


<img width="3840" height="1824" alt="vrhelm" src="https://github.com/user-attachments/assets/c86cc693-5efb-4f41-89f1-6e888d2a9a02" />

Play VR video in a Meta Quest headset while controlling everything from a PC.

The headset only displays. Choosing the video, playback, position, zoom, picture and passthrough are all done with the mouse and keyboard on the computer, in a control panel that shows a live preview of what the wearer sees.

- **No app to install on the headset.** The Meta Quest Browser opens one page and enters VR. No developer mode, no sideloading.
- **Video from folders, links or Real-Debrid.** Share folders on the PC, paste a link to a video file, or resolve a file-host link or magnet through a Real-Debrid account.
- **Most VR layouts.** Flat, 180°, 360°, fisheye (any lens angle) and YouTube's 360° cubemap, in 2D, side-by-side or top-bottom.
- **Passthrough.** Show the real room around or behind the picture, with chroma key and packed-alpha cut-outs.
- **Per-video memory.** Every video keeps its own format, position and picture settings and the place where it was stopped.

## Requirements

- A computer with [Node.js](https://nodejs.org) 18 or newer (Windows, macOS or Linux).
- A Meta Quest headset on the same network. Any WebXR browser works as a viewer; passthrough needs a headset and browser that offer an immersive AR session.

## Quick start

1. Download or clone this repository.
2. Start the server:
   - Windows: double-click `start.bat`
   - macOS / Linux: `./start.sh`
   - or by hand: `npm install`, then `node server.js --dir "/path/to/videos"`

   The start scripts install the two dependencies on first run.
3. The control panel opens at `http://localhost:8080/control`. Press **＋** to add a video folder, or **🔗** to open a link.
4. In the headset, open the browser and go to the address printed in the terminal and shown top-right in the control panel, for example `https://192.168.1.23:8443/vr`.
   - The first visit shows a certificate warning, because the certificate is generated on your own computer. Choose **Advanced → Proceed**.
   - Press **Enter VR** once. The browser requires this one press; nothing else is done in the headset.
   - Bookmark the page.

On Windows, allow Node.js through the firewall for **private networks** when asked, otherwise the headset cannot reach the computer.

## Video sources

### Folders

Add any number of folders in the control panel or with `--dir`. Sub-folders are scanned. Files with the extensions `.mp4 .m4v .mov .webm .mkv` are listed.

### Links

Copy a link and press **Ctrl+V** anywhere in the control panel, or press **🔗** next to the search box.

| You paste | What happens |
| --- | --- |
| A link to a video file (`https://…/video.mp4`) | Plays as it is. No account needed. |
| A file-host link | Real-Debrid turns it into a direct link, then it plays. |
| A magnet link or a 40-character info hash | Added to the Real-Debrid account. If Real-Debrid already has the torrent it plays within a few seconds; otherwise the dialog shows the download progress and playback starts by itself when it is ready. A torrent with several videos is listed as a group to pick from. |

Opened links stay in a **Links** list above the folders, with their own remembered settings and position, until removed with ✕.

### Real-Debrid

Real-Debrid is optional and only needed for file-host links and magnets. To connect it, press **🔗**, paste the API key from [real-debrid.com/apitoken](https://real-debrid.com/apitoken) and press **Connect**. The dialog then also lists the torrents already on the account; click one to play it.

The key is stored in `data/config.json` on the computer running VR Helm and is sent to `api.real-debrid.com` only. It can also be supplied in the `REALDEBRID_API_TOKEN` environment variable instead of being saved.

VR Helm has no catalogue and no search: it plays what you give it. Use it with content you have the right to access, and within Real-Debrid's terms.

### How remote video is streamed

The headset never contacts the remote host. It asks the computer for the video exactly as for a local file, and the computer relays the bytes. Seeking works, the original quality is kept, and nothing is transcoded or written to disk. The computer therefore needs enough download speed for the video's bitrate, and the control panel's live preview is a second stream of the same file: turn off **Live video in this preview** on a slow connection.

## Controls

Mouse and keyboard, on the preview:

| Action | Result |
| --- | --- |
| Drag | Turn / tilt the video (it follows the cursor) |
| Wheel | Zoom |
| Right-drag (or Alt-drag) | Move the picture up / down / left / right |
| Alt + wheel | Move the picture closer / further |
| Shift-drag | Roll |
| Double-click | Centre the video on where the headset is looking |
| Space | Play / pause |
| ← → (Shift: 30 s) | Seek 5 s |
| ↑ ↓ | Volume |
| `[` `]` | Speed |
| `+` `-` | Zoom |
| `R` | Centre on the headset direction, level |
| `0` | Reset position |
| `P` | Passthrough on / off |
| `G` | Orientation grid in the headset |
| `L` / `M` | Loop / mute |
| Ctrl+V | Open the copied link |

The preview uses the same shader as the headset. With **Headset view** on, it looks where the headset looks, so it shows what the wearer sees (left eye). Double-click a slider's label to reset it.

### Panels

| Panel | Controls |
| --- | --- |
| Format | Flat / 180° / 360° / fisheye (180, 190, 200, 220 or any angle) / cube, lens trim, stereo Auto / 2D / SBS / TB, swap eyes, force 2D, flat aspect |
| Position | Rotation, tilt, roll, zoom, height, shift, depth, horizontal and vertical stereo offset, centre on gaze |
| Picture | Brightness, contrast, saturation, gamma, hue, warmth, sharpness |
| Passthrough | Show the real room, room dimming, picture opacity, soft edge, round window, chroma key (colour picker, tolerance, softness, spill), packed alpha |
| Playback | Speed, loop, A-B loop, what to do at the end (stop / next in folder) |
| Presets | Save and apply named setups |
| Headset & preview | Render scale, foveation, motion smoothing, pause when the headset comes off, compositor video layer, preview options |

## Format detection

The format of a video is detected the first time it is loaded, and can always be changed by hand in the **Format** panel. **Format → Auto** runs detection again and clears that video's saved settings.

**Metadata in the file.** A file that carries VR metadata describes itself: Google's spherical-video boxes in MP4 / MOV (360°, 180°, cube; mono, side-by-side, top-bottom) and the stereo and projection fields in WebM / MKV.

A 360° video downloaded from YouTube is stored as six cube faces in a 3 × 2 grid (an equi-angular cubemap), not as one stretched panorama. It is recognised and shown with **Projection → Cube**.

**Markers in the file name.** Most files carry no metadata, so the name is read as well. A marker in the name wins over the metadata.

| Marker | Meaning |
| --- | --- |
| `_180`, `_180x180`, `VR180` | 180° equirectangular |
| `_360` | 360° equirectangular |
| `_EAC` | 360° cube (equi-angular cubemap, YouTube layout) |
| `_FISHEYE`, `_F180` | 180° fisheye |
| `_FISHEYE190`, `_RF52` | 190° fisheye |
| `_MKX200` | 200° fisheye |
| `_MKX220`, `_VRCA220` | 220° fisheye |
| `_LR`, `_SBS`, `_3DH` (`_RL` = swapped) | Side by side |
| `_TB`, `_OU`, `_3DV`, `OverUnder` (`_BT` = swapped) | Top / bottom |
| `_ALPHA` | Packed-alpha passthrough file |

No metadata and no marker: flat 2D.

## Supported video

Decoding is done by the headset's browser, so support depends on the headset.

- Containers: MP4 / M4V / MOV and WebM. MKV is offered but depends on the browser.
- Codecs: H.264, H.265, VP9 and AV1 (AV1 is hardware-decoded on Quest 3 / 3S only). Above 4K use H.265 or AV1.
- The preview needs the desktop browser to decode the file too. If it cannot, the headset is unaffected; turn off **Live video in this preview**.

## Command-line options

```
node server.js [options] [video folders...]

--dir <folder>     video folder to share (repeatable)
--port <n>         HTTPS port for the headset          (default 8443)
--http-port <n>    HTTP port for the control panel     (default 8080)
--http-lan         also expose the HTTP port on the network
--lan-control      allow the control panel from other devices
--allow-host <h>   extra host name the server may be addressed by
--data <folder>    where settings, presets and the certificate are kept (default ./data)
--no-open          do not open the control panel automatically
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Headset cannot open the page | Same network as the computer; allow Node.js through the firewall (private networks); guest Wi-Fi / "AP isolation" blocks device-to-device traffic |
| **Enter VR** is greyed out | The page must be `https://…:8443/vr` with the certificate warning accepted |
| No sound / video will not start | Press **Enter VR** again (the browser only allows playback after a press) |
| Stutter on very large files | Lower **Render scale**, raise **Foveation**, try **Compositor video layer**, use 5 GHz / 6 GHz Wi-Fi |
| Depth looks wrong | **Swap eyes**, or pick SBS / TB by hand |
| Picture is bent | Wrong projection or angle: check **Format**, fine-tune with **Angle** and **Lens trim** |
| A 360° video looks like a grid of six tiles | It is a cubemap (typical for YouTube downloads): choose **Projection → Cube** |
| Preview black, headset fine | The desktop browser cannot decode the codec; turn off the live preview |
| A link is refused | The message says why: not a video file, unsupported host, Real-Debrid refusing the file, key rejected. Real-Debrid errors are passed on as they are |
| A link plays without sound or not at all | The file's codecs are not ones the browser can decode (for example AC3 / DTS audio in an MKV). Links are played as they are, not transcoded |
| IP address changed | The address is printed at start and shown in the control panel; give the computer a fixed IP in the router to keep the bookmark valid |

USB alternative without a certificate (needs developer mode): `adb reverse tcp:8080 tcp:8080`, then open `http://localhost:8080/vr` in the headset.

## Security and privacy

VR Helm is meant for a home network you trust. It has no accounts and no passwords.

- The control panel, the folder browser and every `/api` route answer only to the computer running the server (unless `--lan-control` is given).
- Other devices on the network can open the viewer page and stream the videos that were shared or opened, nothing else. They cannot open new links or browse the disk.
- Requests addressed to unknown host names and cross-site requests are refused.
- The Real-Debrid key is never sent to the browser pages, and neither are source links or download addresses. Download addresses are kept in memory only and resolved again when they expire.
- The `data` folder holds the settings, the generated certificate with its private key, and the Real-Debrid key. Keep it out of version control and backups you share; it is listed in `.gitignore`.

## Limitations

- Not included: subtitles, audio-track selection, spatial (ambisonic) audio, haptic scripts, online libraries, AI background removal.
- Links: no catalogue or search, no HLS / DASH playlists, no transcoding. Of the debrid services only Real-Debrid is supported.
- Format metadata is read from local files only, not from links.
- Cube projection covers YouTube's mono equi-angular layout. Other cubemap layouts are not supported.
- Fisheye uses an ideal equidistant lens plus a trim slider, not per-lens calibration profiles.
- Packed alpha (`_ALPHA` files) decodes the DeoVR-style layout as an open-source packer implements it: matte at 40 % size in the red channel, wrapped around the frame edges.
- **Compositor video layer** is experimental. It only engages for plain 180° / 360° video with no zoom, picture or cut-out adjustments, and falls back to the shader automatically.

## How it works

```
PC browser  ── WebSocket ──┐
(control.html)             │   server.js: one shared state, relays every change
                           ├── HTTPS range requests: video bytes ──┬── files on the computer
Headset browser ─ WebSocket┘                                       └── links / Real-Debrid (relayed)
(vr.html, WebXR)
```

One server holds a single player state. The control panel edits it, every connected viewer follows it, and the headset reports back its playback position and head orientation.

| File | Role |
| --- | --- |
| `server.js` | Library scan, video streaming, link relay, state hub, per-video memory, presets, certificate |
| `meta.js` | Reads the VR metadata inside MP4 / WebM / MKV files |
| `remote.js` | Link probing, the Real-Debrid API client, the upstream request used by the relay |
| `public/shared/state.js` | The state model and file-name detection, shared by server and pages |
| `public/shared/scene.js` | The projection / stereo / keying / colour shader, used by both pages |
| `public/shared/player.js` | Binds a `<video>` element to the shared playback state |
| `public/shared/sync.js` | WebSocket link with automatic reconnect |
| `public/vr.html`, `public/vr.js` | Headset page: WebXR session, passthrough, status reporting |
| `public/control.html`, `public/control.js`, `public/control.css` | Control panel |

## Development

There is no build step: the server is plain Node.js (ES modules) and the pages are served as written.

```
npm install
node server.js --no-open --data ./data-dev --dir /path/to/test/videos
```

- Use a separate `--data` folder while developing, so tests do not touch real settings.
- The colour theme is a set of CSS variables at the top of `public/control.css` (repeated in the `<style>` block of `public/vr.html`).
- Dependencies: [`ws`](https://github.com/websockets/ws) and [`selfsigned`](https://github.com/jfromaniello/selfsigned). [three.js](https://threejs.org) r188 is vendored in `public/vendor/three`.
- New source files start with the same copyright and licence header as the existing ones.

## Licence

Copyright © 2026 Christopher Dickinson.

VR Helm is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but **without any warranty**; without even the implied warranty of merchantability or fitness for a particular purpose. The full text is in [LICENSE](LICENSE), and the running server shows it at `/license`.

Third-party code keeps its own licence: three.js (in `public/vendor/three`, with its licence file), `ws` and `selfsigned` are MIT-licensed.

---

VR Helm · © 2026 Christopher Dickinson · [GPL-3.0-or-later](LICENSE)
