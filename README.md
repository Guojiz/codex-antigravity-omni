中文 | [English](./README.en.md)

# Codex Antigravity Omni

[![Version](https://img.shields.io/badge/version-1.4.1-2563eb)](https://github.com/Guojiz/codex-antigravity-omni)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-059669)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-f59e0b)](./package.json)

> [!CAUTION]
> **仅供个人自用**：本项目只在本机转发你自己 Google 账号的请求，不提供额度、账号或密钥，不绕过任何付费与配额。非官方通道可能导致账号被限流或封禁，**风险自担**。详见 [免责声明 / Disclaimer](./DISCLAIMER.md)。

把 Google Antigravity（Gemini 4 系列全模态能力）完整接入 OpenAI Codex Desktop / CLI：主会话跨轮直看视频与 PDF、原生听音频、实时 Google Search Grounding、Nano Banana 3 生图/改图、临时 429 静默排队、防 408 大载荷超时保护，以及原生 SwiftUI macOS 菜单栏额度监控。

纯 Node.js 20+，**零外部 npm 依赖**，完全复用本机 [antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway)（默认 `http://127.0.0.1:9897`）与现有账号池，无需额外 API Key。

---

## 为什么需要它

直接把 `antigravity-gateway` 接到 Codex `0.179.0` 时，存在几处结构性断层：

1. **音频被两处截断**：网关模型目录未把 `audio` 写入 `input_modalities`；同时媒体解析层只识别嵌套 `input_audio` 对象，不识别 Codex Responses API 发出的 `audio_url`。
2. **视频与 PDF 无法直接进主会话**：Codex 客户端（Rust 二进制 `0.179.0`）原生输入仅支持 `text`、`image`、`audio`，缺少 `input_video`、`input_file` 与 `video_read` 工具（尽管 OpenAI 服务端 Responses API 已为 `gpt-6.3-astra` 定义了 `input_video_reference` + `video_read`）。
3. **Computer Use 与多轮视觉线程容易体积膨胀或变糊**：默认 64 MB 请求体上限与 30s `headersTimeout` 在连续桌面截图下容易触发 408；而简单一刀切关闭 `supports_image_detail_original` 又会让 Computer Use 窗口截图被降采样，导致小字按钮和坐标点击精度下降。
4. **临时 429 冷却会直接打断长会话**：账号池短时冷却时缺少静默 SSE 保活排队机制，多会话并发时容易反复失败。
5. **缺少实时额度可见性**：Codex 侧默认看不到本机网关的 5 小时/周周期剩余额度、并发槽位与冷却排队状态。

**Codex Antigravity Omni (v1.4.1)** 通过「可移植网关 `v8` 补丁 + 12 工具 `gemini-omnimodal` MCP Server + 原生 macOS 菜单栏应用」补齐上述链路。深入协议剖析见 [docs/architecture.md](./docs/architecture.md)。

---

## 核心架构概览

```text
Codex Desktop / CLI (0.179+)
 ├── 原生主会话链路（v8 补丁 + 配置升级，支持 --revert 完整回滚）
 │    ├── 统一模型目录 + Effort 档位（自动合并 *-low/medium/high/xhigh）
 │    ├── 原生主会话听音频（input_modalities 开放 audio + 兼容 audio_url）
 │    ├── Computer Use 全套适配（原图保清 + 最近 3 张滚动瘦身 + >3.5 MB 异步压图 + ::browser-complete 双 phase 拆分与防中断续接）
 │    ├── 主会话媒体回填（[[OMNI_MEDIA_REF:...]] -> tool_result.media，模拟 Antigravity）
 │    ├── 抗 408 与静默排队（256MB 上限 / 900s 超时 / 120s keepAlive / 429 最多 4 轮保活等待）
 │    ├── 原生实时联网搜索（web_search = "live"）
 │    └── 仅回环额度接口（GET /v1/codex-usage -> Codex usage_url / CLI / Menu Bar）
 │
 └── gemini-omnimodal 本地 MCP（stdio JSON-RPC 2.0，12 个工具，60 扩展名 / 52 唯一 MIME）
      ├── 主会话直注（跨轮可见/可听，不撑爆 Codex rollout 记录）
      │    └── load_video · load_document · load_audio · unload_media
      └── 网关直连分析、生成与观测
           └── inspect_video · inspect_document · inspect_audio · inspect_media_batch
               generate_image_file · edit_image_file · antigravity_quota · gemini_search
```

---

## 能力矩阵

| 能力 | 原生 Antigravity | 默认接入 Codex | Codex Antigravity Omni v1.4.1 |
| :--- | :---: | :---: | :---: |
| 统一模型目录与 Effort 档位 | ✅ | 需手动维护 | ✅ 自动合并生成/同步 |
| Computer Use 与高清视觉（防滚雪球） | ✅ | 易膨胀或被降采样变糊 | ✅ 原图细节 + 最近 3 张工具截图滚动瘦身 + >3.5 MB 自动压 JPEG + 256 MB 上限 |
| 主会话原生听音频 | ✅ | ❌ 两处截断 | ✅ `audio` 模态 + `audio_url` 兼容 + `load_audio` |
| 主会话跨轮看视频 / 读 PDF | ✅ (`FunctionResponsePart`) | ❌ 客户端协议无入口 | ✅ `load_video` / `load_document` + `v7` 网关回填 |
| 独立视频 / 文档 / 音频 / 批处理分析 | ✅ | ❌ | ✅ 60 扩展名 / 52 唯一 MIME（含 4K ffmpeg 自动代理、PDF 切片） |
| 实时 Google Search Grounding | ✅ | ⚠️ 常被设为 `disabled` | ✅ `web_search = "live"` + `gemini_search`（支持域名优先） |
| Nano Banana 3 / Flash Image 生图改图 | ✅ | 会话内 | ✅ `generate_image_file` / `edit_image_file` 落盘 + 内联回显 |
| 临时 429 冷却静默排队 | ✅ | ❌ 直接报错 | ✅ 最多 4 轮 / 单次最长 180s 保活等待，支持 `AbortSignal` 秒退 |
| 抗 408 大载荷与长超时保护 | ✅ | ❌ 64 MB / 30s headers | ✅ 256 MB body/prompt、900s 请求超时、120s headers/keepAlive |
| 实时额度监控 | 面板 | ❌ | ✅ `/v1/codex-usage` + `antigravity_quota` + `npm run quota` + macOS Menu Bar |
| Codex 内置 Realtime WebRTC 语音按钮 | N/A | ❌ | ❌ OpenAI 专有 Realtime 协议（硬边界） |
| Veo 视频生成 / 独立 TTS / 上游推理摘要 | 视通道而定 | ❌ | ❌ 当前本地网关未暴露或受上游限制（硬边界） |

---

## 12 个 MCP 工具（`gemini-omnimodal`）

### 主会话直注（跨后续多轮持续可见/可听）

| 工具 | 作用与限制 |
| :--- | :--- |
| `load_video` | 将本地视频（自动代理/原文件 **≤ 12 MB**，默认上限 720p，支持 `start_sec`/`end_sec`/`fps`/`max_height`）缓存并写入 `[[OMNI_MEDIA_REF:...]]`，由网关 `v7` 补丁在请求时直接回填至模型上下文（画+音）。 |
| `load_document` | 将本地 PDF / Office / Notebook 文档（**≤ 15 MB**，PDF 支持 `page_start`/`page_end` 分页切片）缓存并回填至主会话上下文。 |
| `load_audio` | 将本地音频以原生 MCP `AudioContent` 直接附着到当前主会话（超过 **8 MB** 或非直连格式自动压为单声道 24 kHz MP3，支持 `start_sec`/`end_sec`）。 |
| `unload_media` | 按 `media_id`（格式 `omni_<16 位十六进制>`）或 `all: true` 卸载主会话媒体缓存（删除 `.bin` 并标记 `unloaded: true`）。 |

> 主会话回填安全上限：每次请求最多回填 **3 个**最新活跃引用、总字节不超过 **35 MiB**，缓存目录权限 `0o700`、文件权限 `0o600`，自动清理 **24 小时**前的过期条目。

### 网关直连分析、生成与观测

| 工具 | 作用与关键参数 |
| :--- | :--- |
| `inspect_video` | 单轮原生视听分析（默认代理上限 **38 MB**，转码后硬上限 **68 MB**），支持 `start_sec`/`end_sec`/`fps`/`max_height`/`model`/`reasoning_effort`。 |
| `inspect_document` | 单轮原生 PDF / Office / Notebook 视觉与结构解析（默认上限 **38 MB**，PDF 支持 `page_start`/`page_end`），支持 `model`/`reasoning_effort`。 |
| `inspect_audio` | 长音频转写、时间戳、人声/音乐/环境音分析（默认上限 **28 MB**），支持 `start_sec`/`end_sec`/`model`/`reasoning_effort`。 |
| `inspect_media_batch` | 单轮联合分析 **1–8 个**混合文件（视频/音频/PDF/Office/图片），按文件数自动分配预算 `max(8, floor(48 / count))` MB。 |
| `generate_image_file` | 调用 `gemini-nano-banana-3`（默认）或 `gemini-3.1-flash-image` 生图，支持 7 种宽高比（`1:1`、`16:9`、`9:16`、`4:3`、`3:4`、`3:2`、`2:3`），直接落盘并内联返回图片。 |
| `edit_image_file` | 基于 **1–3 张**本地参考图（单张 ≤ **18 MB**）进行编辑或合成，落盘并内联返回图片。 |
| `antigravity_quota` | 读取本机 `GET /v1/codex-usage`，展示 Gemini 与 Claude/3P 池的 5 小时/周周期剩余百分比、重置倒计时、并发槽位、冷却排队队列与已脱敏账号池状态。 |
| `gemini_search` | 通过 `/v1/messages`（`web_search_20250305`）执行 Google Search Grounding，支持可选 `domain` 域名优先，返回摘要与来源 URL。 |

### 媒体格式覆盖（`src/media-prep.mjs`）

本地预处理表精确覆盖 **60 个文件扩展名 / 52 种唯一 MIME 类型**（并配合上游网关支持更多格式）：

- **视频**：12 扩展名 / 9 MIME（`.mp4`、`.mov`、`.m4v`、`.webm`、`.avi`、`.mkv`、`.mpeg`、`.mpg`、`.3gp`、`.3gpp`、`.flv`、`.wmv`）
- **音频**：13 扩展名 / 11 MIME（`.mp3`、`.wav`、`.wave`、`.m4a`、`.aac`、`.flac`、`.ogg`、`.opus`、`.aiff`、`.aif`、`.amr`、`.weba`、`.pcm`）
- **图片**：11 扩展名 / 9 MIME（`.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.heic`、`.heif`、`.avif`、`.bmp`、`.tif`、`.tiff`）
- **文档 / 办公 / 代码**：24 扩展名 / 23 MIME（`.pdf`、`.doc`、`.docx`、`.dotx`、`.xls`、`.xlsx`、`.ppt`、`.pptx`、`.odt`、`.ods`、`.odp`、`.rtf`、`.ipynb`、`.txt`、`.md`、`.csv`、`.json`、`.html`、`.htm`、`.xml`、`.css`、`.js`、`.ts`、`.py`）

---

## 抗 408 与冷却排队保护

网关 `v7` 补丁（标记 `/* codex-antigravity-omni-patch-v7 */`）会将 `src/omni-gateway-addon.cjs` 复制进目标 `antigravity-gateway/src/` 目录，做到完全可移植且支持 `--revert` 干净卸载：

| 层级 | 参数 / 机制 | 原默认值 | Omni v7 默认值 |
| :--- | :--- | :--- | :--- |
| 网关体积上限 | `REQUEST_LIMIT` / `PROMPT_BYTE_LIMIT` | 64 MB | **256 MB** |
| 网关请求超时 | `REQUEST_TIMEOUT` | 300s | **900s** |
| Node HTTP 超时 | `server.requestTimeout` | `REQUEST_TIMEOUT + 10s` | `REQUEST_TIMEOUT + 30s`（**930s**） |
| Node HTTP 连接 | `headersTimeout` / `keepAliveTimeout` | 30s / 默认 | **120s** / **120s** |
| 429 冷却排队 | `sendWithCooldownWait` | 直接返回 429 | 静默保活等待，最多 **4 轮**、单轮上限 **180s**，响应 `AbortSignal` 秒退 |
| Computer Use 截图保清与瘦身 | `supports_image_detail_original` + `optimizeToolImages` | 依上游配置 / 无历史裁剪 | 开启 **`true`** 保清 + 仅留最新 **3 张**工具截图 + 单图 **> 3.5 MB** 自动压 JPEG (`2048px`) |
| Codex 重试与空闲 | `request_max_retries` / `stream_max_retries` / `stream_idle_timeout_ms` | 默认 | **8** / **8** / **600000**（600s） |

---

## 实时额度监控

补丁会在网关新增**仅限本机回环访问**的 `GET /v1/codex-usage` 路由（非回环返回 `403`，响应头 `Cache-Control: no-store`，账号邮箱自动脱敏为 `ab***@domain`）：

1. **Codex 内置对接**：`setup-codex.mjs` 自动写入 `[model_providers.antigravity]` 的 `usage_url = "http://127.0.0.1:9897/v1/codex-usage"`。
2. **MCP 工具**：会话内随时调用 `antigravity_quota`。
3. **CLI 状态行**：运行 `npm run quota` 输出单行摘要（例如 `AGY 5h:82%(3h12m) · 7d:65%(4d2h) · 3P:90% · slots:1/12`，冷却排队时追加 `WAIT:N`）。
4. **原生 SwiftUI macOS 菜单栏应用（`AntigravityQuotaBar`）**：
   - 系统要求：macOS 13.0+ 与 Xcode Command Line Tools（`swiftc`）
   - 编译并启动：`npm run menubar`
   - 顺带安装开机自启 LaunchAgent（`com.guojiz.antigravity-quota-bar`）：`npm run menubar:autostart`
   - 每 6 秒轮询 `/v1/codex-usage`，展示 Gemini 与 Claude/3P 额度进度条（≥40% 绿 / ≥15% 橙 / <15% 红）、并发槽位、冷却排队倒计时与脱敏账号池状态。

---

## 快速开始

### 前置条件

- 已安装并登录本机 [antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway)（默认 `http://127.0.0.1:9897`）
- Node.js `>=20.0.0`
- 推荐安装 `ffmpeg` / `ffprobe`（用于视频代理与音频压缩，macOS：`brew install ffmpeg`）
- 可选：Python `pypdf` 或 PyMuPDF（`fitz`），仅在使用 `page_start`/`page_end` 切片 PDF 时需要
- 可选：`xcode-select --install`（仅在编译 macOS `AntigravityQuotaBar` 时需要）

### 一键安装与自检

```bash
git clone https://github.com/Guojiz/codex-antigravity-omni.git
cd codex-antigravity-omni
npm run install:omni
```

`install:omni` 自动执行 4 步（修改前均保留 `.omni-orig` 备份）：

1. 对本机 `antigravity-gateway` 应用 `v7` 补丁并复制 `src/omni-gateway-addon.cjs`，通过 `node --check` 校验语法。
2. 升级或重建 `$CODEX_HOME/antigravity-models.json`（默认 `~/.codex`），更新 `$CODEX_HOME/config.toml`（写入 `usage_url`、重试/空闲超时、`web_search = "live"` 与 `[mcp_servers.gemini-omnimodal]`）。
3. 尝试通过 macOS LaunchAgent（`io.github.leefeee.antigravity-gateway`）重启网关；若健康检查失败会自动回滚补丁（非 LaunchAgent 环境请手动重启网关）。
4. 运行 `npm run doctor`（共 15 项端到端检查，涵盖补丁、模型列表、额度接口、配置、原生 `audio_url`、MCP 握手与工具链实测）。

重启 Codex Desktop 或新开 Codex CLI 会话后生效。

### 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `npm run install:omni` | 一键打补丁、配 Codex、重启网关并跑 `doctor`（支持 `--skip-doctor`、`--no-patch`） |
| `npm run patch` | 应用网关 `v7` 补丁（可传 `--gateway-dir <path>`） |
| `npm run patch:check` | 检查网关 `v7` 补丁与 `omni-gateway-addon.cjs` 安装状态 |
| `npm run patch:revert` | 从 `.omni-orig` 备份回滚补丁并移除 `src/omni-gateway-addon.cjs` |
| `npm run setup` | 更新 Codex 配置与模型目录（支持 `--dry-run`、`--uninstall`、`--rebuild-catalog`） |
| `npm run setup:rebuild` | 从本机网关重新生成合并版 `antigravity-models.json` |
| `npm run doctor` | 执行端到端自检（支持 `--keep-fixtures` 保留测试样本） |
| `npm run quota` | 输出单行实时额度与并发槽位摘要 |
| `npm run menubar` | 编译并启动 macOS 原生菜单栏额度监控 |
| `npm run menubar:autostart` | 编译启动并注册 macOS 登录自启 LaunchAgent |
| `npm test` | 运行 `node --test test/*.test.mjs` 单元测试 |

CLI bin 别名：`codex-antigravity-omni-mcp`、`codex-antigravity-omni-install`、`codex-antigravity-omni-setup`、`codex-antigravity-omni-patch`、`codex-antigravity-omni-doctor`。

---

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ANTIGRAVITY_GATEWAY_URL` | `http://127.0.0.1:9897` | 本机网关地址 |
| `ANTIGRAVITY_GATEWAY_API_KEY` | 空（回环时自动读取 `$CODEX_HOME` 配置） | 网关 API 令牌（兼容 `ANTIGRAVITY_CLIENT_API_KEY`） |
| `ANTIGRAVITY_GATEWAY_DIR` | 自动探测 | 显式指定 `antigravity-gateway` 安装目录 |
| `CODEX_HOME` | `~/.codex` | Codex 配置目录 |
| `ANTIGRAVITY_OMNI_MODEL` | `gemini-4-neon` | MCP 默认分析与搜索模型 |
| `ANTIGRAVITY_OMNI_FAST_MODEL` | `gemini-helium` | 快速分诊模型 |
| `ANTIGRAVITY_OMNI_IMAGE_MODEL` | `gemini-nano-banana-3` | 默认生图/改图模型 |
| `ANTIGRAVITY_OMNI_CACHE_DIR` | `~/.antigravity-gateway/omni-media` | 主会话媒体回填缓存目录 |
| `ANTIGRAVITY_OMNI_MAX_TOOL_IMAGES` | `3`（`0` 表示关闭裁剪） | 转发上游时保留的最新工具截图数量（防 Computer Use 滚雪球） |
| `ANTIGRAVITY_OMNI_MAX_IMAGE_BYTES` | `3670016`（3.5 MiB，`0` 关闭） | 超过该字节的单张图片自动压为高质量 JPEG |
| `ANTIGRAVITY_OMNI_MAX_IMAGE_DIM` | `2048`（范围 `512`–`4096`） | 超大单图自动压缩时的最大边长像素 |
| `ANTIGRAVITY_OMNI_MAX_WAIT_ROUNDS` | `4`（最小 `1`） | 临时 429 最大静默等待轮数 |
| `ANTIGRAVITY_OMNI_MAX_WAIT_SECONDS` | `180`（最小 `10`） | 单轮冷却等待上限（秒） |
| `ANTIGRAVITY_DOCTOR_MODEL` | `gemini-helium` | `doctor` 自检使用的模型 |
| `ANTIGRAVITY_GATEWAY_BODY_LIMIT` | `268435456`（256 MB） | 网关侧请求体字节上限（补丁后默认） |
| `ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT` | `268435456`（256 MB） | 网关侧提示词字节上限（兼容 `ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT`） |
| `ANTIGRAVITY_GATEWAY_TIMEOUT_MS` | `900000`（900s） | 网关侧请求超时毫秒数（补丁后默认） |

---

## 文档与变更日志

- 深入架构与协议对比：[docs/architecture.md](./docs/architecture.md)
- 版本变更记录：[CHANGELOG.md](./CHANGELOG.md)
- English README：[README.en.md](./README.en.md)

---

## 协议与致谢

- 本项目以 [MIT License](./LICENSE) 开源（Copyright (c) 2026 Guojiz）。
- 集成并致谢 [LeeFeee/antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway)（MIT License）。

---

## 免责声明 / Disclaimer

本项目仅用于个人在自己账号下的技术研究与效率优化，不提供任何额度、账号或密钥，不绕过任何付费与配额机制，亦与 Google、OpenAI 及 Antigravity 官方无任何关联。使用非官方通道接入订阅额度可能违反服务条款并导致账号受限或封禁，相关风险由使用者自行承担。请勿用于转售、共享或商业分发。软件按 MIT 协议“现状”提供，作者不对数据安全、服务稳定性及使用后果作任何担保。

- **只转发你自己的请求**：不共享账号、不分发 Key、不允许转售。
- **别塞敏感数据**：聊天记录里只存约 40 字节的媒体引用（`[[OMNI_MEDIA_REF:...]]`），但请求本身仍会经过本机网关与上游通道。
- 完整条款：[DISCLAIMER.md](./DISCLAIMER.md)
