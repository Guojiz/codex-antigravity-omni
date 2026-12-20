[中文](./README.md) | English

# Codex Antigravity Omni

[![Version](https://img.shields.io/badge/version-1.4.1-2563eb)](https://github.com/Guojiz/codex-antigravity-omni)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-059669)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-f59e0b)](./package.json)

> [!CAUTION]
> **Personal use only**: this project only forwards requests from your own Google account on your own machine. It ships no quota, account, or key, and bypasses no paywall or quota mechanism. Unofficial access can get an account throttled or banned — **at your own risk**. See [Disclaimer](./DISCLAIMER.md).

Bring Google Antigravity (Gemini 4 omni-modal capabilities) to OpenAI Codex Desktop / CLI: true main-context video and PDF hydration across follow-up turns, native audio input, live Google Search grounding, Nano Banana 3 image generation/editing, silent 429 cooldown wait queueing, anti-408 large-payload timeouts, and a native SwiftUI macOS Menu Bar quota monitor.

Pure Node.js 20+ with **zero external npm dependencies**. Reuses your local [antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway) (`http://127.0.0.1:9897`) and existing account pool with no extra API keys required.

---

## Why This Exists

Connecting `antigravity-gateway` to Codex `0.179.0` out of the box hits several structural gaps:

1. **Audio is truncated in two places**: the gateway catalog does not expose `audio` in `input_modalities`, and the multimedia parser expects nested `input_audio` objects instead of Codex Responses API `audio_url` fields.
2. **Video and PDF cannot enter the main conversation natively**: the Codex `0.179.0` Rust binary supports only `text`, `image`, and `audio` inputs, lacking `input_video`, `input_file`, and `video_read` (even though OpenAI's server-side Responses API documents `input_video_reference` + `video_read` for `gpt-6.3-astra`).
3. **Computer Use & multi-turn vision threads risk either bloat or blurry clicks**: default 64 MB caps and 30s `headersTimeout` time out on screenshot-heavy runs, while globally forcing `supports_image_detail_original: false` downscales Computer Use screenshots and hurts small-label / coordinate click accuracy.
4. **Temporary 429 cooldowns abort active turns**: without silent SSE keep-alive waiting during short account-pool cooldowns, concurrent sessions fail prematurely.
5. **No live quota visibility**: Codex does not show local 5-hour/weekly quota windows, concurrency slots, or cooldown wait queues by default.

**Codex Antigravity Omni (v1.4.1)** closes these gaps with a portable gateway `v8` patch, a 12-tool `gemini-omnimodal` MCP server, and a native SwiftUI macOS Menu Bar app. See [docs/architecture.md](./docs/architecture.md) for the full technical breakdown.

---

## Architecture Overview

```text
Codex Desktop / CLI (0.179+)
 ├── Native main-context path (portable v8 gateway patch + Codex config, clean --revert)
 │    ├── Consolidated model catalog + effort sliders (*-low/medium/high/xhigh)
 │    ├── Native audio input (audio modality exposed + audio_url compatibility)
 │    ├── Full Computer Use parity (original detail + rolling 3-screenshot pruning + >3.5 MB async JPEG + ::browser-complete commentary/final_answer phase split & bare-completion rescue)
 │    ├── Main-context media hydration ([[OMNI_MEDIA_REF:...]] -> tool_result.media)
 │    ├── Anti-408 & cooldown wait queue (256MB cap / 900s timeout / 120s keepAlive / up to 4 silent 429 waits)
 │    ├── Native live web search (web_search = "live")
 │    └── Loopback-only quota endpoint (GET /v1/codex-usage -> usage_url / CLI / Menu Bar)
 │
 └── gemini-omnimodal local MCP server (stdio JSON-RPC 2.0, 12 tools, 60 extensions / 52 unique MIME types)
      ├── True main-context injection (visible/audible across follow-up turns without bloating rollout files)
      │    └── load_video · load_document · load_audio · unload_media
      └── Direct gateway analysis, generation & observability
           └── inspect_video · inspect_document · inspect_audio · inspect_media_batch
               generate_image_file · edit_image_file · antigravity_quota · gemini_search
```

---

## Capability Matrix

| Capability | Native Antigravity | Default Codex + Gateway | Codex Antigravity Omni v1.4.1 |
| :--- | :---: | :---: | :---: |
| Consolidated models & effort levels | ✅ | Manual setup | ✅ Auto-built / synced |
| Computer Use & crisp vision (no payload snowball) | ✅ | Bloats or gets downscaled | ✅ Original detail + latest 3 tool screenshots rolling prune + >3.5 MB auto-JPEG + 256 MB cap |
| Native main-context audio | ✅ | ❌ Truncated in 2 places | ✅ `audio` modality + `audio_url` + `load_audio` |
| Main-context video / PDF across follow-ups | ✅ (`FunctionResponsePart`) | ❌ Missing in client protocol | ✅ `load_video` / `load_document` + `v7` hydration |
| One-shot video / doc / audio / batch analysis | ✅ | ❌ | ✅ 60 extensions / 52 unique MIME types (4K ffmpeg proxy, PDF slicing) |
| Live Google Search grounding | ✅ | ⚠️ Often `disabled` | ✅ `web_search = "live"` + `gemini_search` (domain priority) |
| Nano Banana 3 / Flash Image gen & edit | ✅ | In-thread only | ✅ `generate_image_file` / `edit_image_file` (save + inline preview) |
| Temporary 429 cooldown wait queue | ✅ | ❌ Fails immediately | ✅ Up to 4 rounds / 180s per wait, instant `AbortSignal` exit |
| Anti-408 large-payload timeouts | ✅ | ❌ 64 MB / 30s headers | ✅ 256 MB body/prompt, 900s request timeout, 120s headers/keepAlive |
| Live quota monitoring | Panel | ❌ | ✅ `/v1/codex-usage` + `antigravity_quota` + `npm run quota` + macOS Menu Bar |
| Built-in Codex Realtime WebRTC voice button | N/A | ❌ | ❌ Proprietary OpenAI Realtime protocol (hard boundary) |
| Veo video gen / standalone TTS / upstream reasoning summary | Varies | ❌ | ❌ Not exposed by local gateway / upstream-limited (hard boundary) |

---

## The 12 MCP Tools (`gemini-omnimodal`)

### True Main-Context Injection (persists across follow-up turns)

| Tool | Behavior & Limits |
| :--- | :--- |
| `load_video` | Caches a local video (auto-proxy or raw **≤ 12 MB**, default 720p max height, optional `start_sec`/`end_sec`/`fps`/`max_height`) and emits `[[OMNI_MEDIA_REF:...]]`, which the `v7` gateway addon hydrates into `tool_result.media` (visual + audio) across turns. |
| `load_document` | Caches a local PDF / Office / Notebook document (**≤ 15 MB**, optional PDF `page_start`/`page_end` slicing) and hydrates it into the main conversation context across turns. |
| `load_audio` | Returns a local audio clip directly as native MCP `AudioContent` (auto-compressed to mono 24 kHz MP3 under **8 MB** when needed; optional `start_sec`/`end_sec`). |
| `unload_media` | Unloads cached main-context media by `media_id` (`omni_<16 hex chars>`) or `all: true` (deletes `.bin` and marks `unloaded: true`). |

> Hydration guardrails: at most **3** most recent active refs and **35 MiB** combined per turn. Cache directory uses `0o700` permissions, entry files use `0o600`, and entries older than **24 hours** are automatically pruned.

### Direct Gateway Analysis, Generation & Observability

| Tool | Behavior & Key Options |
| :--- | :--- |
| `inspect_video` | One-shot native visual+audio analysis (default auto-proxy budget **38 MB**, hard post-transcode cap **68 MB**); supports `start_sec`, `end_sec`, `fps`, `max_height`, `model`, `reasoning_effort`. |
| `inspect_document` | One-shot native PDF / Office / Notebook visual & layout parsing (default **38 MB**, optional PDF `page_start`/`page_end`); supports `model`, `reasoning_effort`. |
| `inspect_audio` | Long-audio transcription, timestamps, speaker/tone, music, and ambient analysis (default **28 MB**); supports `start_sec`, `end_sec`, `model`, `reasoning_effort`. |
| `inspect_media_batch` | Jointly analyzes **1–8** mixed local files (video, audio, PDF, Office, images) in one request; per-file budget `max(8, floor(48 / count))` MB. |
| `generate_image_file` | Generates images via `gemini-nano-banana-3` (default) or `gemini-3.1-flash-image` with 7 aspect ratios (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`), saves to disk, and returns inline preview. |
| `edit_image_file` | Edits or combines **1–3** local reference images (≤ **18 MB** each), saves to disk, and returns inline preview. |
| `antigravity_quota` | Queries local `GET /v1/codex-usage` for Gemini and Claude/3P 5-hour/weekly remaining percentages, reset countdowns, concurrency slots, cooldown wait queue, and masked account pool status. |
| `gemini_search` | Runs Google Search grounding through `/v1/messages` (`web_search_20250305`), with optional `domain` prioritization and cited source URLs. |

### MIME Coverage (`src/media-prep.mjs`)

Exact local media-prep coverage: **60 file extensions / 52 unique MIME types** (plus additional formats supported upstream by the gateway):

- **Video**: 12 extensions / 9 MIME types (`.mp4`, `.mov`, `.m4v`, `.webm`, `.avi`, `.mkv`, `.mpeg`, `.mpg`, `.3gp`, `.3gpp`, `.flv`, `.wmv`)
- **Audio**: 13 extensions / 11 MIME types (`.mp3`, `.wav`, `.wave`, `.m4a`, `.aac`, `.flac`, `.ogg`, `.opus`, `.aiff`, `.aif`, `.amr`, `.weba`, `.pcm`)
- **Image**: 11 extensions / 9 MIME types (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.heic`, `.heif`, `.avif`, `.bmp`, `.tif`, `.tiff`)
- **Documents / Office / Code**: 24 extensions / 23 MIME types (`.pdf`, `.doc`, `.docx`, `.dotx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`, `.ipynb`, `.txt`, `.md`, `.csv`, `.json`, `.html`, `.htm`, `.xml`, `.css`, `.js`, `.ts`, `.py`)

---

## Anti-408 Timeouts & Cooldown Wait Queue

The gateway `v7` patch (`/* codex-antigravity-omni-patch-v7 */`) copies `src/omni-gateway-addon.cjs` directly into `antigravity-gateway/src/` for full portability and clean `--revert` removal:

| Layer | Setting / Mechanism | Original Default | Omni v7 Default |
| :--- | :--- | :--- | :--- |
| Gateway body/prompt caps | `REQUEST_LIMIT` / `PROMPT_BYTE_LIMIT` | 64 MB | **256 MB** |
| Gateway request timeout | `REQUEST_TIMEOUT` | 300s | **900s** |
| Node HTTP request timeout | `server.requestTimeout` | `REQUEST_TIMEOUT + 10s` | `REQUEST_TIMEOUT + 30s` (**930s**) |
| Node HTTP headers / keepAlive | `headersTimeout` / `keepAliveTimeout` | 30s / Node default | **120s** / **120s** |
| 429 cooldown wait queue | `sendWithCooldownWait` | Fails immediately | Silent wait, up to **4 rounds**, **180s** max single wait, instant exit on `AbortSignal` |
| Computer Use image clarity & pruning | `supports_image_detail_original` + `optimizeToolImages` | Upstream / unpruned | **`true`** for sharp UI + keep latest **3** tool screenshots + **> 3.5 MiB** auto-JPEG (`2048px`) |
| Codex retries & idle timeout | `request_max_retries` / `stream_max_retries` / `stream_idle_timeout_ms` | Codex default | **8** / **8** / **600000** (600s) |

---

## Live Quota Monitoring

The `v7` patch adds a **loopback-only** `GET /v1/codex-usage` endpoint (non-loopback returns `403`, `Cache-Control: no-store`, account emails masked to `ab***@domain`):

1. **Codex native integration**: `setup-codex.mjs` sets `usage_url = "http://127.0.0.1:9897/v1/codex-usage"` under `[model_providers.antigravity]`.
2. **MCP tool**: call `antigravity_quota` directly inside any Codex session.
3. **CLI one-liner**: `npm run quota` prints a compact status line (e.g., `AGY 5h:82%(3h12m) · 7d:65%(4d2h) · 3P:90% · slots:1/12`, appending `WAIT:N` when cooldown waiters are active).
4. **Native SwiftUI macOS Menu Bar app (`AntigravityQuotaBar`)**:
   - Requires macOS 13.0+ and Xcode Command Line Tools (`swiftc`).
   - Build & launch: `npm run menubar`
   - Build, launch & enable login autostart LaunchAgent (`com.guojiz.antigravity-quota-bar`): `npm run menubar:autostart`
   - Polls `/v1/codex-usage` every 6 seconds with color-coded Gemini & Claude/3P bars (≥40% green, ≥15% orange, <15% red), concurrency slot counters, cooldown wait banner, and masked account pool status.

---

## Quick Start

### Prerequisites

- Local [antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway) installed and signed in (default `http://127.0.0.1:9897`)
- Node.js `>=20.0.0`
- Recommended: `ffmpeg` / `ffprobe` for automatic video proxying and audio compression (`brew install ffmpeg` on macOS)
- Optional: Python `pypdf` or PyMuPDF (`fitz`) for PDF `page_start`/`page_end` slicing
- Optional: `xcode-select --install` (only needed to compile the macOS `AntigravityQuotaBar` app)

### One-Command Install

```bash
git clone https://github.com/Guojiz/codex-antigravity-omni.git
cd codex-antigravity-omni
npm run install:omni
```

`install:omni` performs 4 steps (saving `.omni-orig` backups before modifying any file):

1. Copies `src/omni-gateway-addon.cjs` into `antigravity-gateway/src/`, applies the `v7` patch, and verifies syntax via `node --check`.
2. Updates or rebuilds `$CODEX_HOME/antigravity-models.json` (defaults to `~/.codex`) and configures `$CODEX_HOME/config.toml` (`usage_url`, retries/idle timeout, `web_search = "live"`, and `[mcp_servers.gemini-omnimodal]`).
3. Restarts `antigravity-gateway` via its macOS LaunchAgent (`io.github.leefeee.antigravity-gateway`) when present, automatically reverting if the health check fails (restart manually on non-LaunchAgent setups).
4. Runs `npm run doctor` (15 end-to-end checks covering patch verification, `/v1/models`, `/v1/codex-usage`, Codex config, native `audio_url`, MCP handshake, and live tool checks).

Restart Codex Desktop (or open a new Codex CLI session) to activate all changes.

### Common Commands

| Command | Purpose |
| :--- | :--- |
| `npm run install:omni` | Patch gateway, configure Codex, restart gateway, and run `doctor` (`--skip-doctor`, `--no-patch`) |
| `npm run patch` | Apply the gateway `v7` patch (optional `--gateway-dir <path>`) |
| `npm run patch:check` | Verify `v7` patch markers and `src/omni-gateway-addon.cjs` installation |
| `npm run patch:revert` | Restore `.omni-orig` backups and remove `src/omni-gateway-addon.cjs` |
| `npm run setup` | Configure Codex catalog & config (`--dry-run`, `--uninstall`, `--rebuild-catalog`) |
| `npm run setup:rebuild` | Rebuild a consolidated `antigravity-models.json` from the live gateway |
| `npm run doctor` | Run end-to-end verification (`--keep-fixtures` preserves generated test media) |
| `npm run quota` | Print a one-line live quota and concurrency summary |
| `npm run menubar` | Compile and launch the native macOS `AntigravityQuotaBar` app |
| `npm run menubar:autostart` | Compile, launch, and register the login autostart LaunchAgent |
| `npm test` | Run `node --test test/*.test.mjs` unit tests |

CLI bin aliases: `codex-antigravity-omni-mcp`, `codex-antigravity-omni-install`, `codex-antigravity-omni-setup`, `codex-antigravity-omni-patch`, `codex-antigravity-omni-doctor`.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `ANTIGRAVITY_GATEWAY_URL` | `http://127.0.0.1:9897` | Local gateway base URL |
| `ANTIGRAVITY_GATEWAY_API_KEY` | empty (auto-read from `$CODEX_HOME` on loopback) | Gateway bearer token (also accepts `ANTIGRAVITY_CLIENT_API_KEY`) |
| `ANTIGRAVITY_GATEWAY_DIR` | auto-discovered | Explicit `antigravity-gateway` directory override |
| `CODEX_HOME` | `~/.codex` | Codex configuration directory |
| `ANTIGRAVITY_OMNI_MODEL` | `gemini-4-neon` | Default MCP analysis and search model |
| `ANTIGRAVITY_OMNI_FAST_MODEL` | `gemini-helium` | Fast triage model |
| `ANTIGRAVITY_OMNI_IMAGE_MODEL` | `gemini-nano-banana-3` | Default image generation/editing model |
| `ANTIGRAVITY_OMNI_CACHE_DIR` | `~/.antigravity-gateway/omni-media` | Main-context media hydration cache directory |
| `ANTIGRAVITY_OMNI_MAX_TOOL_IMAGES` | `3` (`0` disables pruning) | Latest tool screenshots retained in transit (prevents Computer Use snowballing) |
| `ANTIGRAVITY_OMNI_MAX_IMAGE_BYTES` | `3670016` (3.5 MiB, `0` disables) | Threshold above which a single image is auto-transcoded to JPEG |
| `ANTIGRAVITY_OMNI_MAX_IMAGE_DIM` | `2048` (range `512`–`4096`) | Max image dimension when compressing oversized images |
| `ANTIGRAVITY_OMNI_MAX_WAIT_ROUNDS` | `4` (min `1`) | Max silent retry rounds on temporary 429 cooldown |
| `ANTIGRAVITY_OMNI_MAX_WAIT_SECONDS` | `180` (min `10`) | Max wait duration (seconds) per cooldown round |
| `ANTIGRAVITY_DOCTOR_MODEL` | `gemini-helium` | Model used by `npm run doctor` |
| `ANTIGRAVITY_GATEWAY_BODY_LIMIT` | `268435456` (256 MB) | Gateway request body limit (patched default) |
| `ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT` | `268435456` (256 MB) | Gateway prompt byte limit (alias: `ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT`) |
| `ANTIGRAVITY_GATEWAY_TIMEOUT_MS` | `900000` (900s) | Gateway request timeout in ms (patched default) |

---

## Documentation & Changelog

- Technical deep dive & protocol comparison: [docs/architecture.md](./docs/architecture.md)
- Release history: [CHANGELOG.md](./CHANGELOG.md)
- 中文文档：[README.md](./README.md)

---

## License & Attribution

- Released under the [MIT License](./LICENSE) (Copyright (c) 2026 Guojiz).
- Integrates with and credits [LeeFeee/antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway) (MIT License).

---

## Disclaimer

For personal research and efficiency use on your own account only. This project provides no quota, account, or key, bypasses no payment or quota mechanism, and is not affiliated with Google, OpenAI, or Antigravity. Bridging subscription quota over an unofficial path may violate terms of service and lead to a throttled or banned account; you assume that risk. Do not resell, share, or redistribute commercially. Provided "as is" under the MIT License, without warranty of data security, stability, or fitness for use.

- **Your requests only**: no account sharing, no key distribution, no resale.
- **No sensitive data**: chat records keep only a ~40-byte media reference (`[[OMNI_MEDIA_REF:...]]`), but requests still pass through your local gateway and the upstream channel.
- Full text: [DISCLAIMER.md](./DISCLAIMER.md)
