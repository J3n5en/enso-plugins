---
name: capture-video
description: >-
  Records raw demo footage from a desktop display/window or an automated
  Chromium browser session with EnsoCode MCP tools, capturing synchronized
  pointer and keyboard timing for screenplay editing. 适用于录制功能演示、Bug 复现或交互流程视频。
---

# Record Raw Demo Footage

Choose between **browser Chrome DevTools Protocol (CDP) capture** (best for web apps — hidden OS cursor and
synchronized pointer/shortcut timing) and **native OS capture** (best for
desktop apps, simulators, terminals, or macOS system audio).

## 1. Check Toolchain Readiness

Call MCP tool `capture_doctor` first:

- `capture_doctor` reports `ready: true` when `ffmpeg`, `ffprobe`, `libvpx-vp9`, and `libopus` are available (Node.js `>= 22` is required).
- It also reports optional `libx264` (used for `.mp4` encoding and for the intermediate `.mp4` written before 2-pass `.gif` palette conversion), `aac` (required for `.mp4` with audio), and OS native capture helpers.

## 2. Choose the Capture Path

### Path A: Automated Browser Capture (Playwright + CDP)

Preferred for local web servers and web apps because it runs without OS Screen
Recording prompts and captures exact pointer and keyboard coordinates:

1. Import `startCapture` from the bundled EnsoCode plugin helper
   `../../src/helpers/cdp-recorder.mjs` (relative to this skill's directory, i.e.
   `<plugin-dir>/src/helpers/cdp-recorder.mjs`) via `pathToFileURL`, and write
   frames into a unique temporary directory:
   ```js
   import fs from "node:fs/promises";
   import os from "node:os";
   import path from "node:path";
   import { pathToFileURL } from "node:url";

   // Resolve <plugin-dir> from the installed enso.opencapture plugin directory
   const { startCapture } = await import(
     pathToFileURL(path.join(pluginDir, "src/helpers/cdp-recorder.mjs"))
   );

   const captureDir = await fs.mkdtemp(path.join(os.tmpdir(), "open-capture-cdp-"));
   const session = await startCapture(page, captureDir, {
     protectAllTyping: false, // optional: set true to force {"mode":"protected"} on every input
   });

   // Drive interactions with trusted Playwright input (page.click, locator.click,
   // page.mouse, page.keyboard).
   const { manifestPath } = await session.stop("feature-demo", "passed");
   ```
   - **Defaults & optional parameters**: `startCapture` defaults to `hideCursor: true`, `captureKeyboard: true`, `maxWidth: 3200`, `maxHeight: 2000`, `everyNthFrame: 1`, and auto-detected `platform` (`"macos" | "windows" | "linux"`). `session.stop(task?, outcome?)` accepts optional `task` and `outcome` metadata strings stored in `manifest.json`.
   - **Trusted events only**: `cdp-recorder` ignores synthetic DOM events where `event.isTrusted !== true`. Always trigger actions via Playwright's `page.click()`, `locator.click()`, `page.mouse`, and `page.keyboard` APIs rather than `page.evaluate(() => el.click())`.
2. Encode the PNG frame sequence and `manifest.json` into a VP9 WebM video plus
   an adjacent `<output-stem>.json` metadata file (whose `.recording` object
   seeds `screenplay.json`) by calling MCP tool `capture_encode_cdp`
   (`{ manifest_path, output, fps: 30 }`).

### Path B: Native OS Display or Window Capture

Use for native desktop apps, iOS/Android simulators, IDEs, or macOS audio-bearing demos:

1. Enumerate displays and windows with MCP tool `capture_list_sources`.
2. **OS-Specific Prerequisites & Caveats**:
   - **macOS**:
     - Requires Screen Recording permission and `/usr/bin/swiftc` (Xcode Command Line Tools) for window enumeration. If `status` is `"permission_required"` or `permission_granted` is `false`, call `capture_list_sources({ request_permission: true })` once, then ask the user to enable **Screen & System Audio Recording** in **System Settings -> Privacy & Security** and restart EnsoCode if prompted.
     - Window video capture crops the display (`avfoundation`) at the window's initial bounds — keep overlapping windows and notifications clear, and do not move or resize the window mid-take.
     - `system_audio: true` requires a virtual audio loopback device (BlackHole, Loopback, or Soundflower); if none is installed, recording proceeds with `0` audio streams and emits a warning.
   - **Linux**: X11-only (`$DISPLAY` required; Wayland is not supported by `x11grab`). Uses `xrandr` and `xwininfo` to crop display or window regions; `system_audio` is unsupported.
   - **Windows**: Uses FFmpeg `gdigrab` for desktop or window capture (`id` or window `title`); `system_audio` is unsupported.
   - If running inside a sandboxed shell that blocks desktop capture, explain why unsandboxed execution is required and wait for user approval before retrying.
3. **Run a 1–2 Second Smoke Test First**:
   Record a short test clip via `capture_record` (`duration_ms: 1500`) and
   inspect it with `capture_inspect_video` to confirm non-zero duration,
   expected dimensions, and non-blank frames before the full take.
4. **Record the Full Take**:
   - **MCP `capture_record`** (`{ output, screen | window, duration_ms, fps: 30, cursor: "visible" | "hidden", system_audio? }`) **requires** `duration_ms` (`100..300000`) and blocks until recording finishes. Use it when recording self-running animations or user-driven motion.
   - **Driving UI actions during native capture**: Because MCP tool calls block until completion, if you must drive native UI actions concurrently, run the plugin's bundled CLI in the background (`node <plugin-dir>/src/cli/index.mjs record --window <id> --fps 30 --duration-ms <ms> --cursor visible -o recording.webm --json`), execute the UI steps while it records, and wait for the background process to exit.
   - Each recording writes an adjacent `<output-stem>.json` metadata file (whose `.recording` object seeds `screenplay.json`).
   - Set `cursor: "hidden"` only when supplying pointer coordinates in `recording.events` for the synthetic cursor; otherwise keep `cursor: "visible"`.
   - Pass `system_audio: true` on macOS only when sound is part of the demo (audio edits require contiguous clips at `speed: 1`).

## 3. Align Event Coordinates & Timestamps

Every event in `recording.events` must use **full recording pixels** and integer
**`source_ms` anchored to frame 0** of the encoded video. Read
[action-timing.md](./references/action-timing.md) for clock anchoring, Retina/DPR
coordinate scaling, and privacy-safe input rules.

## 4. Hand Off to Editing

Verify the raw video with `capture_inspect_video`, then switch to
[`capture-edit`](../capture-edit/SKILL.md) to author `screenplay.json`, apply
zoom, captions, and two-pass redactions, and visually review preview frames. Keep
temporary raw unredacted frame directories (`open-capture-cdp-*`) intact while
iterating, and delete them once the user approves the final rendered output.
