# Architecture & Protocol Deep Dive

This document explains **why** `codex-antigravity-omni` (v1.4.0) is designed the way it is, how it achieves Antigravity-parity multimodal fidelity inside OpenAI Codex `0.179.0`, and where the hard protocol boundaries remain.

---

## 1. The Protocol Gap: Codex Binary vs. Responses API vs. Antigravity

Three distinct layers determine what media a model can actually see and hear inside a live conversation:

| Layer | Supported Input Modalities / Media Mechanisms | Key Limitation |
| :--- | :--- | :--- |
| **OpenAI server-side Responses API** | Documents `input_video_reference` + `video_read` for `gpt-6.3-astra`, alongside text, image, audio, and file inputs. | Not exposed in the open local Codex Desktop / CLI wire protocol used with custom providers. |
| **Codex Desktop / CLI binary (`0.179.0`, Rust)** | Natively accepts only **`text`**, **`image`**, and **`audio`** input blocks. | No client-side `input_video`, `input_file`, or `video_read` tool support. Sending raw video or PDF bytes into Codex history would fail validation or bloat local rollout logs. |
| **Google Antigravity (`agy`)** | Injects video and PDF attachments as tool-return binary parts via `genai.FunctionResponsePart` (`functionResponse.parts[].inlineData`). | Requires the Antigravity native client runtime unless mirrored by the gateway. |
| **`antigravity-gateway` (unpatched)** | Accepts multimodal payloads on backend endpoints, but exposes only `['text', 'image']` in `input_modalities` and parses nested `input_audio` objects. | Drops Codex `audio_url` blocks; 64 MB body/prompt caps and 30s `headersTimeout` trigger 408 errors on heavy threads; fails immediately on temporary 429 cooldowns; has no quota endpoint for Codex. |

### Why `load_video` / `load_document` Exist Instead of Raw Base64 Tool Output

Because Codex `0.179.0` cannot attach `input_video` or `input_file` directly—and because returning multi-megabyte base64 strings directly inside MCP text responses would permanently bloat Codex's conversation rollout files on disk—we mirror Antigravity's `genai.FunctionResponsePart` pattern **at the gateway boundary** using lightweight marker hydration.

---

## 2. System Topology

```text
┌────────────────────────────────────────────────────────────────────┐
│                       Codex Desktop / CLI (0.179+)                 │
│  • Text / Image (detail safe default: false) / Audio (audio_url)   │
│  • web_search = "live"                                             │
│  • [model_providers.antigravity]: retries=8, idle=600s, usage_url  │
└───────────────────┬─────────────────────────────┬──────────────────┘
                    │ Responses API + SSE         │ MCP stdio (JSON-RPC 2.0)
                    ▼                             ▼
┌─────────────────────────────────┐  ┌───────────────────────────────┐
│  antigravity-gateway (patched)  │  │  gemini-omnimodal MCP server  │
│  marker: omni-patch-v7          │  │  src/mcp-server.mjs (v1.4.0)  │
│  addon:  src/omni-gateway-      │  │                               │
│          addon.cjs              │  │  Main-context injection (4):  │
│                                 │  │   • load_video   (≤ 12 MB)    │
│  1. audio_url parser fix        │  │   • load_document(≤ 15 MB)    │
│  2. input_modalities += 'audio' │  │   • load_audio   (AudioContent│
│  3. safe image detail: false    │  │                   ≤ 8 MB)     │
│  4. 256 MB body & prompt limits │  │   • unload_media              │
│  5. 900s req / 120s hdr & KA    │  │                               │
│  6. hydrateOmniMediaRefs()      │  │  Direct gateway tools (8):    │
│  7. sendWithCooldownWait()      │  │   • inspect_video             │
│  8. GET /v1/codex-usage (local) │  │   • inspect_document          │
└──────────┬──────────────────────┘  │   • inspect_audio             │
           │ reads .bin + .json      │   • inspect_media_batch       │
           ▼                         │   • generate_image_file       │
┌─────────────────────────────────┐  │   • edit_image_file           │
│  Local Omni Media Cache         │◄─┤   • antigravity_quota         │
│  ~/.antigravity-gateway/        │  │   • gemini_search             │
│    omni-media/                  │  └───────────────────────────────┘
│  dir 0o700 / files 0o600        │
│  TTL 24h · max 3 refs · 35 MiB  │  ┌───────────────────────────────┐
└─────────────────────────────────┘  │  Quota Observability          │
                                     │   • AntigravityQuotaBar (mac) │
           GET /v1/codex-usage ◄─────┤     SwiftUI, polls every 6s   │
           (loopback-only, no-store) │   • npm run quota (CLI)       │
                                     └───────────────────────────────┘
```

---

## 3. Main-Context Hydration Lifecycle (`v7`)

When a user asks Codex to "load this video / PDF into the conversation":

1. **Prepare (`src/media-prep.mjs`)**:
   - `load_video` calls `prepareVideo(..., { maxRawMb: 12, maxHeight: 720 })`. Oversized files, non-direct containers (e.g., `.mkv`, `.avi`, `.flv`, `.wmv`), trims (`start_sec`/`end_sec`), or frame-rate caps (`fps`) are transcoded with `ffmpeg` into a fast-start H.264 (`yuv420p`) + mono AAC `.proxy.mp4`.
   - `load_document` calls `prepareDocument(..., { maxRawMb: 15, pageStart, pageEnd })`. PDF page slicing uses Python `pypdf` with a fallback to PyMuPDF (`fitz`).
2. **Persist (`src/omni-media-cache.mjs`)**:
   - Ensures cache directory (`ANTIGRAVITY_OMNI_CACHE_DIR` or `~/.antigravity-gateway/omni-media`) exists with mode `0o700`.
   - Prunes entries older than **24 hours** (`PRUNE_MAX_AGE_MS = 86_400_000`).
   - Generates ID matching `^omni_[a-f0-9]{16}$`.
   - Writes raw bytes to `<id>.bin` (`0o600`) and metadata `{ id, mimeType, filename, bytes, createdAt, unloaded: false }` to `<id>.json` (`0o600`).
3. **Emit Reference Marker (`src/mcp-server.mjs`)**:
   - Returns only a short text block containing `[[OMNI_MEDIA_REF:omni_<16 hex chars>]]` plus human-readable metadata. Codex rollout logs store **bytes**, not megabytes.
4. **Hydrate on Every Request (`src/omni-gateway-addon.cjs`)**:
   - Immediately after `MEDIA_STORE.resolveNormalized(normalized, { scope: mediaScope, signal })`, the patched gateway invokes `OMNI_ADDON.hydrateOmniMediaRefs(resolved, { gatewayLog })`.
   - It scans `normalized.messages` **from newest to oldest** (`tool_result` parts, falling back to `message.text`), deduplicating IDs.
   - Skips missing files, invalid IDs, and entries where `meta.unloaded === true`.
   - Enforces strict per-turn injection caps:
     - `MAX_HYDRATED_MEDIA_REFS = 3` (at most 3 most recent active refs)
     - `MAX_HYDRATED_MEDIA_BYTES = 35 * 1024 * 1024` (35 MiB combined)
   - Attaches `{ type: 'media', id, mediaType, data: base64, filename }` onto `part.media`, mirroring Antigravity's `functionResponse.parts[].inlineData` so the upstream Gemini model natively sees/hears the media across follow-up turns.
5. **Unload (`unload_media`)**:
   - `unload_media({ media_id })` or `unload_media({ all: true })` deletes `<id>.bin` and sets `unloaded: true` in `<id>.json`. On the next turn, hydration skips the marker cleanly without breaking conversation history.

### Native Audio Injection (`load_audio`)

Unlike video and PDF, Codex `0.179.0` *does* understand MCP `AudioContent`. `load_audio` prepares the clip with `forInlineAttachment: true` (capping at **8 MB** and transcoding non-direct MIME types or oversized files to mono 24 kHz MP3) and returns `{ type: 'audio', data: base64, mimeType }` directly inside the tool result.

---

## 4. Portable Gateway Patch `v7`

`scripts/patch-gateway.mjs` applies an idempotent, marker-guarded patch (`/* codex-antigravity-omni-patch-v7 */`):

- **Self-contained addon copy**: copies `src/omni-gateway-addon.cjs` directly into `<gateway>/src/omni-gateway-addon.cjs` and verifies it with `node --check`. No runtime dependency back to this repo remains inside the gateway.
- **Clean upgrade & rollback**: recognizes legacy markers `v1`–`v5` and starts from `.omni-orig` backups when upgrading. `--revert` restores `.omni-orig` for both `src/multimedia.js` and `antigravity-gateway.js`, verifies syntax with `node --check`, and removes `src/omni-gateway-addon.cjs`. On any patch failure mid-run, snapshots are restored automatically.
- **Exact modifications**:
  1. `src/multimedia.js`: extracts `block.audio_url` (string or `{ url }`) and handles `input_audio`/`audio` blocks carrying `data`, `url`, `file_id`, `file_path`, or `path`.
  2. `antigravity-gateway.js`:
     - Loads `OMNI_ADDON = require('./src/omni-gateway-addon.cjs')`.
     - Raises `REQUEST_LIMIT` default from `64 MB` to `256 MB` (`ANTIGRAVITY_GATEWAY_BODY_LIMIT`).
     - Raises `PROMPT_BYTE_LIMIT` default from `64 MB` to `256 MB` (`ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT` / `ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT`).
     - Raises `REQUEST_TIMEOUT` default from `300_000` ms to `900_000` ms (`ANTIGRAVITY_GATEWAY_TIMEOUT_MS`).
     - Exposes `audio` in `input_modalities` when `supportsAudio` is true.
     - Enables `supports_image_detail_original: supportsImages` (also synced by `scripts/setup-codex.mjs`) for pixel-sharp Computer Use screenshots, paired with `OMNI_ADDON.pruneToolImages(normalized, { gatewayLog })` before `MEDIA_STORE.resolveNormalized(...)` and async `await OMNI_ADDON.optimizeToolImages(resolved, { gatewayLog })` after it (rolling-window pruning + >3.5 MiB cached auto-JPEG compression).
     - Invokes `OMNI_ADDON.hydrateOmniMediaRefs(resolved, { gatewayLog })` after media resolution.
     - Wraps both primary `pool.send(...)` and search-resume `pool.send(...)` calls in `OMNI_ADDON.sendWithCooldownWait(...)`.
     - Adds loopback-only `GET /v1/codex-usage` ahead of the `/dashboard` route handler.
     - Sets `server.requestTimeout = REQUEST_TIMEOUT + 30000` (930s default), `server.headersTimeout = 120000`, and `server.keepAliveTimeout = 120000`.

### Computer Use Screenshot Optimization (`optimizeToolImages` + Original Detail)

In Codex `unified-computer-use` (`cua_repl`), `@oai/sky` explicitly requests `detail: "original"` so the model can read small UI labels and aim pixel coordinates accurately. Globally forcing `supports_image_detail_original: false` avoids 4K PNG bloat but downscales Computer Use screenshots.

Starting in **v1.4.0 (patch `v7`)**, `OMNI_ADDON.pruneToolImages` + async `OMNI_ADDON.optimizeToolImages` solve both sides cleanly at the gateway transport layer without mutating Codex's local rollout history:
1. **Pre-resolution rolling-window pruning (`pruneToolImages`)**: runs on `normalized` **before** `MEDIA_STORE.resolveNormalized(...)` so dropped screenshots are never decoded or counted against `maxTotalBytes`. Walks messages from newest to oldest, retaining only the latest **3** `tool_result` image attachments (`ANTIGRAVITY_OMNI_MAX_TOOL_IMAGES`), keeping `resultSegments` in sync, and replacing older tool screenshots with a compact text notice. Non-image tool media (audio/video/PDF) and user-uploaded images are never pruned.
2. **Async cached single-image protection (`optimizeToolImages`)**: runs asynchronously after `MEDIA_STORE.resolveNormalized(...)` with a bounded in-memory LRU cache (32 entries keyed by SHA-256 + max dimension) so repeated turns never stall concurrent SSE streams. Any retained image exceeding **3.5 MiB** (`ANTIGRAVITY_OMNI_MAX_IMAGE_BYTES`) is transcoded off-thread to JPEG (quality 85, max edge `2048px`) via native macOS `sips` or `ffmpeg` fallback inside a private `0o700` temp directory. Normal 1080p/window screenshots pass through untouched at full clarity.

---

## 5. Anti-408 Timeouts & Cooldown Wait Queue

### Request Lifecycle Under Temporary 429 Cooldown

When all eligible accounts hit a short rate-limit cooldown, `antigravity-gateway` throws an error with:
- `status === 429`
- `code === 'account_pool_unavailable'`
- `retryAfterSeconds > 0`

`sendWithCooldownWait` intercepts this error when `retryAfterSeconds <= MAX_SINGLE_WAIT_SECONDS` (default **180s**) and `round < MAX_COOLDOWN_WAIT_ROUNDS` (default **4**):

1. Registers a waiter entry in `activeCooldownWaiters` (exposed via `/v1/codex-usage` under `omni.cooldown_waiters`).
2. Waits `(retrySec + 1) * 1000` ms using `waitWithSignal(ms, signal)` so the SSE connection remains open silently rather than failing the turn.
3. Removes the waiter entry in `finally` (and aborts immediately if `options.signal` fires).
4. Retries `pool.send(...)` on the next round.

On the Codex side, `scripts/setup-codex.mjs` pairs this with `[model_providers.antigravity]` settings:
- `request_max_retries = 8`
- `stream_max_retries = 8`
- `stream_idle_timeout_ms = 600000` (10 minutes)

---

## 6. Loopback Quota API & macOS Menu Bar App

`GET /v1/codex-usage` returns a Codex-compatible rate-limit payload plus extended `omni` telemetry:

- **Access control**: guarded by `DASHBOARD_ACCESS.allows(req.socket?.remoteAddress)`; returns HTTP `403` (`dashboard_local_only`) to non-loopback addresses.
- **Cache headers**: `Cache-Control: no-store`.
- **Privacy**: masks account emails via `maskEmail()` (e.g., `ab***@domain.com`); never returns tokens or secrets.
- **Aggregation**: across multiple accounts in a pool (`gemini`, `3p`), selects the highest `remainingFraction` (best available account) for each `5h` (`18000s`) and `weekly` (`604800s`) window.
- **Extended `omni` fields**: `gateway_version`, `generated_at`, `concurrency` (`active`, `max`, `queued`), `cooldown_waiters`, `groups`, `accounts`, and lifetime `usage` totals.

Consumers:
- **Codex Desktop / CLI**: via `usage_url` in `[model_providers.antigravity]`.
- **MCP tool**: `antigravity_quota`.
- **CLI status line**: `npm run quota` (`scripts/statusline-quota.mjs`, 2s fetch timeout).
- **macOS Menu Bar app**: `macos/AntigravityQuotaBar/AntigravityQuotaBar.swift` (SwiftUI + AppKit, `LSUIElement = true`, macOS 13.0+, polls every 6 seconds with a 4s URL request timeout, honors `ANTIGRAVITY_GATEWAY_URL`, optional LaunchAgent `com.guojiz.antigravity-quota-bar`).

---

## 7. Local Media Prep & Exact MIME Coverage

`src/media-prep.mjs` maps **60 file extensions** to **52 unique MIME types** (aligned with upstream gateway multimodal capabilities):

| Category | Extensions | Unique MIME Types | Preparation Path |
| :--- | :---: | :---: | :--- |
| Video | 12 | 9 | Direct for `.mp4`, `.mov`, `.webm`, `.mpeg`, `.mpg`, `.3gp` when under budget and no trim/fps cap; otherwise `ffmpeg` H.264 + mono AAC proxy (480p cap if duration > 300s). |
| Audio | 13 | 11 | Direct when under budget and no trim (and inline-safe for `load_audio`); otherwise `ffmpeg` mono 24 kHz MP3 (24–96 kbps). |
| Image | 11 | 9 | Passed through directly (`edit_image_file` enforces 18 MB per reference image, 1–3 refs). |
| Document / Office / Code | 24 | 23 | Passed as native raw bytes (preserving layout, charts, formulas, and slides); PDF supports `page_start`/`page_end` slicing via `pypdf` or PyMuPDF (`fitz`). |

Temporary transcoded/sliced files live under `os.tmpdir()/codex-antigravity-omni/` and are cleaned up in `finally` blocks after each request.

---

## 8. Security & Privacy Model

- **Loopback-first credentials**: when `ANTIGRAVITY_GATEWAY_URL` targets loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`) and no explicit API key env var is set, `src/gateway-client.mjs` reads `experimental_bearer_token` from `$CODEX_HOME/config.toml` (or `antigravity.config.toml`) in memory only—never printed or persisted elsewhere.
- **Private media cache**: `0o700` directory, `0o600` files, strict ID regex (`omni_[a-f0-9]{16}`) preventing path traversal, automatic 24-hour TTL pruning, explicit `unload_media`.
- **Masked quota telemetry**: emails are masked before leaving `GET /v1/codex-usage`; non-loopback requests are rejected with `403`.
- **Safe local backups**: gateway and Codex config edits preserve `.omni-orig` backups and validate JS syntax with `node --check` before returning.

---

## 9. Honest Hard Boundaries

The following capabilities are **intentionally out of scope** because of client or upstream protocol limits:

1. **Codex built-in Realtime WebRTC voice button**: relies on OpenAI's proprietary Realtime WebRTC protocol; cannot be routed through `antigravity-gateway`.
2. **Veo video generation**: not exposed through the local gateway API.
3. **Standalone TTS synthesis**: no dedicated text-to-speech synthesis endpoint is integrated here.
4. **Upstream reasoning summaries**: visibility of chain-of-thought/reasoning summaries depends entirely on what the upstream gateway and model API emit.
5. **Native `input_video` / `video_read` in Codex binary**: Codex `0.179.0` lacks those client schema types; main-context video/PDF works reliably through our `load_video`/`load_document` + `v7` gateway hydration layer instead.
