# Changelog

All notable changes to `codex-antigravity-omni` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.0] - 2026-12-20

### Fixed
- **Cross-model conversation switch signature crashes (`src/direct-provider.js` + `sanitizeDirectRequestContents`, gateway patch `v9`)**:
  - **Claude -> Gemini / Gemini effort-switch crash (`Function call is missing a thought_signature in functionCall parts`)**: attaches Google's official `skip_thought_signature_validator` sentinel to historical `model` `functionCall` parts that lack a Gemini `thoughtSignature` (such as calls produced earlier by Claude or an incompatible effort tier), while preserving all valid Gemini signatures untouched.
  - **Gemini -> Claude / Claude thinking crash (`messages.N.content.0.thinking.signature: Field required`)**: captures `part.thoughtSignature` on upstream `thought: true` blocks in `consumeUpstreamValue`, persists it only when signed on Claude models, and strips any pre-existing unsigned `thought: true` blocks (and any Gemini bypass sentinel) before sending to Claude.
- **DNS-rebinding & cross-site guard (`isSafeLocalRequest`) + FFmpeg `-protocol_whitelist file`**:
  - Hardened `/v1/codex-usage` and `/v1/codex-recovery/*` to validate loopback `Host` headers and reject cross-site `Origin` / `Sec-Fetch-Site` requests.
  - Added `-protocol_whitelist file` to the `ffmpeg` fallback inside oversized image compression.

### Added
- **Quota-Reset In-Flight Hold & Persistent Session Auto-Resume Engine (`QuotaRecoveryEngine`, gateway patch `v9`)**:
  - **Online hold & instant wakeup (no premature drops)**: `sendWithCooldownWait` now handles `account_quota_protected` (Gemini 5h < 10% / weekly < 5%), upstream 429 `Resource has been exhausted`, and temporary `account_pool_unavailable` cooldowns. Holds SSE streams alive up to `ANTIGRAVITY_OMNI_MAX_QUOTA_WAIT_SECONDS` (default `600s`), wakes immediately via event notification the moment quota resets, and clears stale `modelCooldowns` / `cooldownUntil` locks.
  - **Persistent interrupted-session queue & auto-resume on quota reset (strictly preserves original model — zero model degradation)**: when a quota reset exceeds in-flight hold duration or the client disconnects while waiting, persists the Codex thread UUID, original model, reasoning effort, and quota group to `~/.antigravity-gateway/state/omni-quota-recovery.json` (`0600`). A background watcher schedules precise wakeups at `resetTime + 3s`, confirms real quota recovery via `QuotaManager`, and automatically resumes queued threads in their original `cwd` via `codex exec resume` (skipping already-active, archived, or subagent/guardian threads).
  - **Control API, MCP & macOS Menu Bar integration**: exposes `omni.quota_recovery` in `/v1/codex-usage`, loopback control endpoints (`/v1/codex-recovery`, `/check`, `/config`, `/resume`, `/clear`), MCP `antigravity_quota` recovery summary, and native toggle/check controls in `AntigravityQuotaBar.app`.

## [1.4.1] - 2026-12-20

### Fixed
- **Computer Use (`cua_repl`) premature turn termination on bare `::browser-complete{...}` & Responses API `phase` support (gateway patch `v8`)**:
  - Root cause: Codex Desktop's `cua_repl` instruction asks models to emit `::browser-complete{title="..."}` as a standalone `phase: "commentary"` message before switching to non-CUA tools or the final reply. Because Gemini has a single text stream and `antigravity-gateway` omitted `phase` (`commentary` / `final_answer`), Gemini could emit a bare `::browser-complete{...}` with zero tool calls, causing Codex to terminate the entire multi-step turn prematurely and leak the raw directive as the final reply.
  - **Protocol compatibility guard (`injectCuaProtocolGuard`)**: automatically appends a concise single-channel rule to `systemInstruction` whenever `cua_repl` tools are declared so Gemini always pairs `::browser-complete{...}` with its next tool call or final reply in the same response.
  - **Bare-completion continuation rescue (`rescueBareBrowserComplete`)**: if Gemini still emits only bare `::browser-complete{...}` with zero tool calls, the gateway silently runs one continuation turn (`reuseConversation: false`) to recover the planned non-CUA tool call or final answer instead of killing the session mid-flight.
  - **Responses API `phase` & dual-message splitting (`prepareCuaResponsesBody` + `wrapResponsesDelta`)**: sets `phase: "commentary"` on tool-accompanied messages and `phase: "final_answer"` on terminal replies, and automatically splits `::browser-complete{...}\n\n<reply>` into separate `commentary` + `final_answer` output items (preserving `url_citation` offsets).

## [1.4.0] - 2026-12-20

### Added
- **Computer Use (`cua_repl`) & Vision Multi-Turn Optimization (`pruneToolImages` + async `optimizeToolImages`)**:
  - **Pre-resolution rolling-window tool screenshot pruning**: runs before `MEDIA_STORE.resolveNormalized` so dropped screenshots are never decoded or counted against `maxTotalBytes`. Retains the latest **3** `tool_result` screenshots in full fidelity (configurable via `ANTIGRAVITY_OMNI_MAX_TOOL_IMAGES`, set `0` to disable), keeps `resultSegments` in sync, and replaces older historical tool screenshots in transit with a compact context note — keeping Codex rollout history untouched.
  - **Async cached single-image safety compression**: off-thread transcoding (with a 32-entry SHA-256 LRU cache to avoid re-encoding on repeated turns or blocking concurrent SSE streams) automatically converts any retained image exceeding **3.5 MiB** (configurable via `ANTIGRAVITY_OMNI_MAX_IMAGE_BYTES` / `ANTIGRAVITY_OMNI_MAX_IMAGE_DIM`, default max edge `2048px`) to JPEG via native macOS `sips` or `ffmpeg` fallback inside a private `0o700` temp directory. Normal 1080p/window screenshots pass through untouched with zero overhead.
  - Preserves non-image tool media (audio/video/PDF) and user-uploaded images untouched during rolling pruning.
- **Gateway patch `v7` (`/* codex-antigravity-omni-patch-v7 */`)**:
  - Hooks `OMNI_ADDON.pruneToolImages(normalized, { gatewayLog })` before `MEDIA_STORE.resolveNormalized` and `await OMNI_ADDON.optimizeToolImages(resolved, { gatewayLog })` right before `hydrateOmniMediaRefs`.
  - Upgrades cleanly from `v1`–`v6` patches.

### Changed
- **Restored `supports_image_detail_original: true` for image-capable models**:
  - Because rolling screenshot pruning and 3.5 MiB single-image compression now bound multi-turn payload size safely, both `scripts/patch-gateway.mjs` and `scripts/setup-codex.mjs` re-enable `supports_image_detail_original: true` so Codex Computer Use screenshots remain pixel-sharp for small UI text and coordinate clicking.

## [1.3.0] - 2026-12-20

### Added
- **True main-context video & document hydration (`load_video`, `load_document`, `unload_media`)**:
  - Caches prepared media locally under `~/.antigravity-gateway/omni-media` (override via `ANTIGRAVITY_OMNI_CACHE_DIR`) with `0o700` directory and `0o600` file permissions, 24-hour TTL pruning, and soft-unload (`unloaded: true` + `.bin` deletion).
  - Emits compact `[[OMNI_MEDIA_REF:omni_<16 hex chars>]]` markers into Codex tool outputs so Codex rollout files stay small while the patched gateway hydrates raw media into `tool_result.media` on every active turn (caps: 3 most recent active refs, 35 MiB combined).
  - Brings the `gemini-omnimodal` MCP server to exactly **12 tools**.
- **Portable gateway patch `v6` (`/* codex-antigravity-omni-patch-v6 */`)**:
  - Copies `src/omni-gateway-addon.cjs` directly into `<gateway>/src/` during `--apply` and removes it cleanly during `--revert`, eliminating fragile cross-repo relative `require()` paths.
  - Upgrades cleanly from legacy `v1`–`v5` patches by restoring `.omni-orig` baselines before applying `v6`.
  - Adds `hydrateOmniMediaRefs(...)` right after `MEDIA_STORE.resolveNormalized(...)`.
- **Native SwiftUI macOS Menu Bar quota monitor (`AntigravityQuotaBar`)**:
  - Replaces the browser-based HUD with a native macOS 13+ Menu Bar app (`LSUIElement = true`) polling `GET /v1/codex-usage` every 6 seconds.
  - Displays Gemini and Claude/3P 5-hour/weekly remaining bars (color-coded green ≥40%, orange ≥15%, red <15%), concurrency slots, cooldown wait banner (`等Xs`), lifetime token totals, and masked account pool status.
  - Compiled and launched via `npm run menubar`, with optional login autostart LaunchAgent (`com.guojiz.antigravity-quota-bar`) via `npm run menubar:autostart`.
- **CLI quota status line (`npm run quota`)**:
  - Compact one-line readout from `scripts/statusline-quota.mjs` with a 2-second timeout and `WAIT:N` indicator during active cooldown queueing.
- **Live `GET /v1/codex-usage` loopback-only endpoint & `antigravity_quota` MCP tool**:
  - Protected by `DASHBOARD_ACCESS.allows(req.socket?.remoteAddress)` (returns `403` to non-loopback callers), `Cache-Control: no-store`, and email masking (`ab***@domain`).
  - Wired into Codex via `usage_url` under `[model_providers.antigravity]`.
- **Anti-408 protection & silent 429 cooldown wait queue**:
  - Raises gateway `REQUEST_LIMIT` and `PROMPT_BYTE_LIMIT` from 64 MB to **256 MB** to prevent TCP 408 deadlocks on heavy vision threads.
  - Raises gateway `REQUEST_TIMEOUT` from 300s to **900s**, `server.requestTimeout` to `REQUEST_TIMEOUT + 30s` (930s), `server.headersTimeout` from 30s to **120s**, and `server.keepAliveTimeout` to **120s**.
  - Adds `sendWithCooldownWait(...)` to silently wait during temporary `429` (`account_pool_unavailable`) cooldowns (up to `4` rounds / `180s` single wait, instant exit on `AbortSignal`).
  - Configures Codex `[model_providers.antigravity]` with `request_max_retries = 8`, `stream_max_retries = 8`, and `stream_idle_timeout_ms = 600000`.
- **Publication-grade bilingual documentation**:
  - Added `README.en.md`, `CHANGELOG.md`, `docs/architecture.md`, and refreshed `README.md` with verified tool counts, exact MIME coverage (60 extensions / 52 unique MIME types), and honest hard boundaries.

### Changed
- **Safe image detail default (`supports_image_detail_original: false`)**:
  - Both `scripts/patch-gateway.mjs` and `scripts/setup-codex.mjs` intentionally default `supports_image_detail_original` to `false` to prevent multi-turn 4K PNG payload bloat in long vision sessions.
- **Consolidated Codex setup**:
  - `scripts/setup-codex.mjs` automatically consolidates `*-{low,medium,high,xhigh}` variants into base models with effort sliders, sets `usage_url` and retry/idle-timeout settings, upgrades `web_search = "disabled"` to `"live"`, and registers `[mcp_servers.gemini-omnimodal]`.
- **Expanded `doctor` verification**:
  - Added checks for `/v1/codex-usage`, `antigravity_quota`, and the `load_video` + `unload_media` cache round-trip alongside existing gateway, config, native `audio_url`, video, PDF, audio, image gen/edit, and Google Search checks (15 total check entries).

### Fixed
- Prevented TCP 408 deadlocks on heavy multi-turn vision threads caused by the 64 MB default request body/prompt cap and 30s `headersTimeout`.
- Prevented multi-turn 4K PNG payload explosion by switching `supports_image_detail_original` back to `false` by default.
- Fixed Codex `audio_url` truncation in `antigravity-gateway` (`src/multimedia.js`) and exposed `audio` in `input_modalities`.

## [1.0.0] - 2026-12-20

### Added
- Initial zero-dependency Node.js 20+ integration connecting OpenAI Codex Desktop / CLI to local `antigravity-gateway` (`127.0.0.1:9897`).
- Gateway compatibility patch enabling Codex Responses API `audio_url` parsing and exposing `audio` in `input_modalities`.
- Local `gemini-omnimodal` MCP server (stdio JSON-RPC 2.0) with initial 8 tools: `inspect_video`, `inspect_document`, `inspect_audio`, `load_audio` (MCP `AudioContent`), `generate_image_file`, `edit_image_file`, `inspect_media_batch`, and `gemini_search`.
- `src/media-prep.mjs` supporting **60 file extensions / 52 unique MIME types** with automatic `ffmpeg` video proxy transcoding, audio compression, and optional Python (`pypdf` / PyMuPDF) PDF page slicing.
- Automated installer (`scripts/install.mjs`), Codex configurator (`scripts/setup-codex.mjs`), gateway patcher (`scripts/patch-gateway.mjs`), and end-to-end diagnostic script (`scripts/doctor.mjs`).
- MIT License with third-party attribution to `LeeFeee/antigravity-gateway`.
