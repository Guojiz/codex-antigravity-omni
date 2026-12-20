#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FAST_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_MODEL,
  callGoogleSearch,
  callImageEdit,
  callImageGeneration,
  callResponses,
  getQuotaUsage
} from './gateway-client.mjs';
import {
  assertSafeImageOutputPath,
  assertValidImageBuffer,
  prepareAudio,
  prepareDocument,
  prepareGenericMedia,
  prepareImageForEdit,
  prepareVideo
} from './media-prep.mjs';
import { saveOmniMedia, unloadOmniMedia } from './omni-media-cache.mjs';

const SERVER_INFO = {
  name: 'gemini-omnimodal',
  version: '1.4.1'
};

const TOOLS = [
  {
    name: 'inspect_video',
    description:
      'Send a local video file (MP4/MOV/WebM/MKV/AVI/MPEG/FLV/WMV/3GP) directly to Gemini via the local Antigravity Gateway for native audio+visual understanding. Automatically transcodes oversized 4K footage into a compact 720p H.264+AAC proxy to stay within gateway limits. Ideal for footage review, shot breakdown, spoken+ambient audio inspection, and visual verification with timestamps. Prefer load_video when the active model needs to directly see the video in its own main conversation context across follow-up turns.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local video file.' },
        prompt: {
          type: 'string',
          description: 'What to analyze in the video (e.g., shot list with timestamps, spoken words, ambient sound, visual checks).'
        },
        model: {
          type: 'string',
          description: `Gemini model slug on local gateway. Defaults to "${DEFAULT_MODEL}". Use "${DEFAULT_FAST_MODEL}" for faster triage.`
        },
        start_sec: { type: 'number', description: 'Optional clip start time in seconds.' },
        end_sec: { type: 'number', description: 'Optional clip end time in seconds.' },
        fps: { type: 'number', description: 'Optional frame rate cap (e.g., 1 or 2) when compressing long videos.' },
        max_height: { type: 'number', description: 'Optional max vertical resolution for auto-proxy (default 720).' },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Reasoning effort level (default "medium").'
        }
      },
      required: ['path', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'inspect_document',
    description:
      'Send a local PDF or Office/Notebook document (PDF, DOCX, DOC, XLSX, XLS, PPTX, PPT, ODT, ODS, ODP, RTF, IPYNB) as native raw bytes directly to Gemini via the local Antigravity Gateway so Gemini natively sees page layout, formulas, charts, slides, and tables instead of lossy text extraction. Prefer load_document when the active model needs to directly see the document in its own main conversation context across follow-up turns.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local document file.' },
        prompt: { type: 'string', description: 'Question or extraction task for the document.' },
        page_start: { type: 'integer', description: 'Optional 1-based start page (for slicing large PDFs).' },
        page_end: { type: 'integer', description: 'Optional 1-based end page (for slicing large PDFs).' },
        model: {
          type: 'string',
          description: `Gemini model slug on local gateway. Defaults to "${DEFAULT_MODEL}".`
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Reasoning effort level (default "medium").'
        }
      },
      required: ['path', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'inspect_audio',
    description:
      'Send a local audio file (MP3/WAV/M4A/FLAC/OGG/OPUS/AAC/AIFF/AMR/WebM) directly to Gemini via the local Antigravity Gateway for native audio understanding: verbatim transcription, timestamps, speaker/tone, music, and ambient sound analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local audio file.' },
        prompt: { type: 'string', description: 'What to listen for or transcribe.' },
        start_sec: { type: 'number', description: 'Optional clip start time in seconds.' },
        end_sec: { type: 'number', description: 'Optional clip end time in seconds.' },
        model: {
          type: 'string',
          description: `Gemini model slug on local gateway. Defaults to "${DEFAULT_MODEL}".`
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Reasoning effort level (default "medium").'
        }
      },
      required: ['path', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'load_audio',
    description:
      'Attach a local audio file directly into the active Codex conversation as native MCP AudioContent (the audio counterpart of view_image), so the active Gemini model hears the audio directly in its own context window. Best for short/medium clips (auto-compressed under 8 MB if needed).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local audio file.' },
        start_sec: { type: 'number', description: 'Optional clip start time in seconds.' },
        end_sec: { type: 'number', description: 'Optional clip end time in seconds.' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'load_video',
    description:
      'Load a local video file into the active main conversation context (visual + audio) via the local Antigravity Gateway across this and subsequent turns until unload_media is called. Automatically transcodes oversized footage into a compact proxy (max 12 MB, default 720p).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local video file.' },
        start_sec: { type: 'number', description: 'Optional clip start time in seconds.' },
        end_sec: { type: 'number', description: 'Optional clip end time in seconds.' },
        fps: { type: 'number', description: 'Optional frame rate cap (e.g., 1 or 2) when compressing long videos.' },
        max_height: { type: 'number', description: 'Optional max vertical resolution for auto-proxy (default 720).' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'load_document',
    description:
      'Load a local PDF or Office/Notebook document (max 15 MB) into the active main conversation context via the local Antigravity Gateway across this and subsequent turns until unload_media is called.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-prefixed path to the local document file.' },
        page_start: { type: 'integer', description: 'Optional 1-based start page (for slicing large PDFs).' },
        page_end: { type: 'integer', description: 'Optional 1-based end page (for slicing large PDFs).' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'unload_media',
    description:
      'Unload previously loaded main-context media (from load_video or load_document) by media_id, or pass all: true to release all cached media items.',
    inputSchema: {
      type: 'object',
      properties: {
        media_id: { type: 'string', description: 'Media ID (omni_<16 hex chars>) returned by load_video or load_document.' },
        all: { type: 'boolean', description: 'Set true to unload all cached media items.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'generate_image_file',
    description:
      'Generate an image via local Antigravity Gateway (Nano Banana 3 or Gemini 3.1 Flash Image), save it directly to a specified local file path, and return the image inline for immediate visual inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed description of the image to generate.' },
        output_path: { type: 'string', description: 'Absolute or ~-prefixed output file path (e.g. /path/to/cover.png).' },
        aspect_ratio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
          description: 'Image aspect ratio (default "1:1").'
        },
        model: {
          type: 'string',
          description: `Image model slug on gateway (e.g. "gemini-nano-banana-3" or "gemini-3.1-flash-image"). Defaults to "${DEFAULT_IMAGE_MODEL}".`
        }
      },
      required: ['prompt', 'output_path'],
      additionalProperties: false
    }
  },
  {
    name: 'edit_image_file',
    description:
      'Edit or combine 1 to 3 local reference images via local Antigravity Gateway (Nano Banana 3 or Gemini 3.1 Flash Image), save the edited result to a specified local file path, and return it inline for immediate visual inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 3,
          description: '1 to 3 local reference image paths to edit or combine.'
        },
        prompt: { type: 'string', description: 'How to edit or combine the reference images.' },
        output_path: { type: 'string', description: 'Absolute or ~-prefixed output file path for the edited image.' },
        aspect_ratio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
          description: 'Optional output aspect ratio.'
        },
        model: {
          type: 'string',
          description: `Image model slug on gateway. Defaults to "${DEFAULT_IMAGE_MODEL}".`
        }
      },
      required: ['image_paths', 'prompt', 'output_path'],
      additionalProperties: false
    }
  },
  {
    name: 'inspect_media_batch',
    description:
      'Send multiple local files (any mix of video, audio, PDF, Office docs, high-res images) together in a single Gemini multimodal request via the local Antigravity Gateway for cross-file comparison or joint analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 8,
          description: 'List of local file paths to send together.'
        },
        prompt: { type: 'string', description: 'Joint analysis or comparison instruction.' },
        model: {
          type: 'string',
          description: `Gemini model slug on local gateway. Defaults to "${DEFAULT_MODEL}".`
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Reasoning effort level (default "medium").'
        }
      },
      required: ['paths', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'antigravity_quota',
    description:
      'Inspect live Antigravity Gateway quota (5-hour and weekly remaining percentages, reset countdowns for Gemini and Claude/3P pools, active concurrency slots, cooldown wait queue, and masked account pool status).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'gemini_search',
    description:
      'Run native Google Search grounding through the local Antigravity Gateway with optional domain prioritization, returning a verified summary and source URL citations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string.' },
        domain: { type: 'string', description: 'Optional domain to prioritize (e.g. "developer.apple.com").' },
        model: {
          type: 'string',
          description: `Gemini model slug on local gateway. Defaults to "${DEFAULT_MODEL}".`
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  }
];

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toResponsesMediaBlock(media) {
  const dataUrl = `data:${media.mimeType};base64,${media.base64}`;
  if (media.mimeType.startsWith('video/')) {
    return { type: 'input_video', video_url: dataUrl, media_type: media.mimeType };
  }
  if (media.mimeType.startsWith('audio/')) {
    return {
      type: 'input_audio',
      audio_url: dataUrl,
      input_audio: { data: media.base64, format: media.mimeType.split('/')[1] || 'mpeg' },
      media_type: media.mimeType
    };
  }
  if (media.mimeType.startsWith('image/')) {
    return { type: 'input_image', image_url: dataUrl, detail: 'original' };
  }
  return {
    type: 'input_file',
    filename: media.filename,
    file_data: dataUrl,
    media_type: media.mimeType
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'inspect_video': {
      const media = await prepareVideo(args.path, {
        startSec: args.start_sec ?? null,
        endSec: args.end_sec ?? null,
        fps: args.fps ?? null,
        maxHeight: args.max_height ?? 720
      });
      try {
        const res = await callResponses({
          model: args.model || DEFAULT_MODEL,
          reasoningEffort: args.reasoning_effort || 'medium',
          input: [{
            role: 'user',
            content: [
              toResponsesMediaBlock(media),
              { type: 'input_text', text: String(args.prompt) }
            ]
          }]
        });
        const meta = `[Gemini Video Inspection | model=${res.model} | sent=${formatBytes(media.sentBytes)}${media.transcoded ? ` (auto-proxy from ${formatBytes(media.originalBytes)})` : ''} | ${res.elapsedMs}ms]`;
        return { content: [{ type: 'text', text: `${meta}\n\n${res.text}` }] };
      } finally {
        media.cleanup();
      }
    }

    case 'inspect_document':
    case 'inspect_pdf': {
      const media = await prepareDocument(args.path, {
        pageStart: args.page_start ?? null,
        pageEnd: args.page_end ?? null
      });
      try {
        const res = await callResponses({
          model: args.model || DEFAULT_MODEL,
          reasoningEffort: args.reasoning_effort || 'medium',
          input: [{
            role: 'user',
            content: [
              toResponsesMediaBlock(media),
              { type: 'input_text', text: String(args.prompt) }
            ]
          }]
        });
        const sliceNote = media.sliced && media.pageInfo ? ` | pages=${media.pageInfo}` : '';
        const meta = `[Gemini Document Inspection | mime=${media.mimeType} | model=${res.model} | sent=${formatBytes(media.sentBytes)}${sliceNote} | ${res.elapsedMs}ms]`;
        return { content: [{ type: 'text', text: `${meta}\n\n${res.text}` }] };
      } finally {
        media.cleanup();
      }
    }

    case 'inspect_audio': {
      const media = await prepareAudio(args.path, {
        startSec: args.start_sec ?? null,
        endSec: args.end_sec ?? null,
        forInlineAttachment: false
      });
      try {
        const res = await callResponses({
          model: args.model || DEFAULT_MODEL,
          reasoningEffort: args.reasoning_effort || 'medium',
          input: [{
            role: 'user',
            content: [
              toResponsesMediaBlock(media),
              { type: 'input_text', text: String(args.prompt) }
            ]
          }]
        });
        const meta = `[Gemini Audio Inspection | model=${res.model} | sent=${formatBytes(media.sentBytes)}${media.transcoded ? ` (compressed from ${formatBytes(media.originalBytes)})` : ''} | ${res.elapsedMs}ms]`;
        return { content: [{ type: 'text', text: `${meta}\n\n${res.text}` }] };
      } finally {
        media.cleanup();
      }
    }

    case 'load_audio': {
      const media = await prepareAudio(args.path, {
        startSec: args.start_sec ?? null,
        endSec: args.end_sec ?? null,
        forInlineAttachment: true
      });
      try {
        const durationNote = media.probe?.durationSec ? `, duration=${media.probe.durationSec.toFixed(1)}s` : '';
        return {
          content: [
            {
              type: 'text',
              text: `Attached native audio: ${media.filename} (${media.mimeType}, ${formatBytes(media.sentBytes)}${durationNote}).`
            },
            {
              type: 'audio',
              data: media.base64,
              mimeType: media.mimeType
            }
          ]
        };
      } finally {
        media.cleanup();
      }
    }

    case 'load_video': {
      const media = await prepareVideo(args.path, {
        maxRawMb: 12,
        startSec: args.start_sec ?? null,
        endSec: args.end_sec ?? null,
        fps: args.fps ?? null,
        maxHeight: args.max_height ?? 720
      });
      try {
        const saved = saveOmniMedia({
          base64: media.base64,
          mimeType: media.mimeType,
          filename: media.filename
        });
        const durationNote = media.probe?.durationSec ? `, duration=${media.probe.durationSec.toFixed(1)}s` : '';
        const proxyNote = media.transcoded ? ` (auto-proxy from ${formatBytes(media.originalBytes)})` : '';
        return {
          content: [{
            type: 'text',
            text: `[[OMNI_MEDIA_REF:${saved.id}]]\nLoaded video ${saved.filename} (${saved.mimeType}, ${formatBytes(saved.bytes)}${proxyNote}${durationNote}). This video is now natively injected into the active main conversation context (visual + audio) across this and subsequent turns until unload_media is called with media_id="${saved.id}" (or all=true).`
          }]
        };
      } finally {
        media.cleanup();
      }
    }

    case 'load_document': {
      const media = await prepareDocument(args.path, {
        maxRawMb: 15,
        pageStart: args.page_start ?? null,
        pageEnd: args.page_end ?? null
      });
      try {
        const saved = saveOmniMedia({
          base64: media.base64,
          mimeType: media.mimeType,
          filename: media.filename
        });
        const sliceNote = media.sliced && media.pageInfo ? `, pages=${media.pageInfo}` : '';
        return {
          content: [{
            type: 'text',
            text: `[[OMNI_MEDIA_REF:${saved.id}]]\nLoaded document ${saved.filename} (${saved.mimeType}, ${formatBytes(saved.bytes)}${sliceNote}). This document is now natively injected into the active main conversation context across this and subsequent turns until unload_media is called with media_id="${saved.id}" (or all=true).`
          }]
        };
      } finally {
        media.cleanup();
      }
    }

    case 'unload_media': {
      const { unloadedIds } = unloadOmniMedia({
        mediaId: args.media_id,
        all: args.all === true
      });
      const text = unloadedIds.length
        ? `Unloaded media from main conversation context: ${unloadedIds.join(', ')}.`
        : 'No matching active media entries found to unload.';
      return { content: [{ type: 'text', text }] };
    }

    case 'generate_image_file': {
      const outPath = assertSafeImageOutputPath(args.output_path);
      const res = await callImageGeneration({
        prompt: String(args.prompt),
        model: args.model || DEFAULT_IMAGE_MODEL,
        aspectRatio: args.aspect_ratio || '1:1'
      });
      const buf = Buffer.from(res.base64, 'base64');
      assertValidImageBuffer(buf);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      return {
        content: [
          {
            type: 'text',
            text: `[Gemini Image Generated | model=${res.model} | saved=${outPath} | ${formatBytes(buf.length)} | ${res.elapsedMs}ms]`
          },
          {
            type: 'image',
            data: res.base64,
            mimeType: res.mimeType
          }
        ]
      };
    }

    case 'edit_image_file': {
      const outPath = assertSafeImageOutputPath(args.output_path);
      const refPaths = Array.isArray(args.image_paths) ? args.image_paths : [];
      if (!refPaths.length || refPaths.length > 3) {
        throw new Error('image_paths must contain 1 to 3 image file paths.');
      }
      const images = [];
      for (const p of refPaths) {
        images.push(await prepareImageForEdit(p));
      }
      const res = await callImageEdit({
        prompt: String(args.prompt),
        images,
        model: args.model || DEFAULT_IMAGE_MODEL,
        aspectRatio: args.aspect_ratio || null
      });
      const buf = Buffer.from(res.base64, 'base64');
      assertValidImageBuffer(buf);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      return {
        content: [
          {
            type: 'text',
            text: `[Gemini Image Edited | model=${res.model} | refs=${images.length} | saved=${outPath} | ${formatBytes(buf.length)} | ${res.elapsedMs}ms]`
          },
          {
            type: 'image',
            data: res.base64,
            mimeType: res.mimeType
          }
        ]
      };
    }

    case 'inspect_media_batch': {
      const paths = Array.isArray(args.paths) ? args.paths : [];
      if (!paths.length) throw new Error('paths must contain at least one file.');
      if (paths.length > 8) throw new Error('paths may contain at most 8 files.');
      const perFileBudgetMb = Math.max(8, Math.floor(48 / paths.length));
      const prepared = [];
      try {
        for (const p of paths) {
          prepared.push(await prepareGenericMedia(p, { maxRawMb: perFileBudgetMb }));
        }
        const contentBlocks = [];
        for (let i = 0; i < prepared.length; i++) {
          const item = prepared[i];
          contentBlocks.push({ type: 'input_text', text: `[Attachment ${i + 1}: ${item.filename} (${item.mimeType})]` });
          contentBlocks.push(toResponsesMediaBlock(item));
        }
        contentBlocks.push({ type: 'input_text', text: String(args.prompt) });

        const res = await callResponses({
          model: args.model || DEFAULT_MODEL,
          reasoningEffort: args.reasoning_effort || 'medium',
          input: [{ role: 'user', content: contentBlocks }]
        });
        const totalSent = prepared.reduce((acc, item) => acc + item.sentBytes, 0);
        const meta = `[Gemini Batch Media Inspection | files=${prepared.length} | model=${res.model} | total=${formatBytes(totalSent)} | ${res.elapsedMs}ms]`;
        return { content: [{ type: 'text', text: `${meta}\n\n${res.text}` }] };
      } finally {
        for (const item of prepared) item.cleanup?.();
      }
    }

    case 'antigravity_quota': {
      const { data } = await getQuotaUsage();
      const omni = data.omni || {};
      const conc = omni.concurrency || {};
      const waiters = omni.cooldown_waiters || [];
      const fmtSec = (sec) => {
        if (!sec || sec <= 0) return '已重置/满额';
        const d = Math.floor(sec / 86400);
        const h = Math.floor((sec % 86400) / 3600);
        const m = Math.floor((sec % 3600) / 60);
        if (d > 0) return `${d}天 ${h}小时后重置`;
        if (h > 0) return `${h}小时 ${m}分后重置`;
        return `${Math.max(1, m)}分钟后重置`;
      };
      const lines = [
        `### Antigravity Quota Live Status (Gateway v${omni.gateway_version || '-'})`,
        `- **并发槽位**: \`${conc.active ?? 0} / ${conc.max ?? 12}\` · **排队**: \`${conc.queued ?? 0}\` · **冷却自动等待中**: \`${waiters.length}\``,
        `- **累计统计**: 请求 \`${omni.usage?.client_requests ?? 0}\` · 总 Token \`${(omni.usage?.total_tokens ?? 0).toLocaleString()}\``,
        ''
      ];
      for (const g of omni.groups || []) {
        lines.push(`**${g.display_name}**`);
        for (const b of g.buckets || []) {
          lines.push(`- ${b.label}: 剩余 **${b.remaining_percent.toFixed(1)}%**（${fmtSec(b.reset_after_seconds)}）`);
        }
        lines.push('');
      }
      const recovery = omni.quota_recovery;
      if (recovery) {
        const waiting = (recovery.pending_sessions || []).filter((s) => s.status === 'waiting_quota');
        const resumed = (recovery.pending_sessions || []).filter((s) => s.status === 'resumed');
        lines.push('**额度恢复自动续跑**');
        lines.push(`- 自动续跑: **${recovery.enabled ? '已开启' : '已关闭'}** · 在线保活上限 \`${recovery.max_inflight_wait_seconds ?? 600}s\` · 等待恢复会话 \`${waiting.length}\` · 已自动恢复 \`${resumed.length}\``);
        for (const s of waiting.slice(0, 5)) {
          lines.push(`  - \`${s.thread_id.slice(0, 8)}\` (${s.model}, 额度组 \`${s.quota_group}\`)：等待额度重置${s.expected_reset_at ? `（预计 ${s.expected_reset_at}）` : ''}`);
        }
        lines.push('');
      }
      if ((omni.accounts || []).length) {
        lines.push('**账号池（已脱敏）**');
        for (const a of omni.accounts) {
          const st = a.cooldown_seconds > 0 ? `冷却 ${a.cooldown_seconds}s` : a.health_state;
          lines.push(`- \`${a.label}\` (${a.plan}): ${st}`);
        }
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    case 'gemini_search': {
      const res = await callGoogleSearch({
        query: String(args.query || '').trim(),
        domain: args.domain,
        model: args.model || DEFAULT_MODEL
      });
      const citations = res.sources.length
        ? `\n\nSources:\n${res.sources.map((s, idx) => `${idx + 1}. [${s.title}](${s.url})`).join('\n')}`
        : '';
      const meta = `[Gemini Google Search | model=${res.model} | sources=${res.sources.length} | ${res.elapsedMs}ms]`;
      return { content: [{ type: 'text', text: `${meta}\n\n${res.text}${citations}` }] };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// --- Minimal spec-compliant MCP stdio JSON-RPC 2.0 transport ---

let useContentLength = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLength) {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (!isNotification) writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'resources/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        writeMessage({ jsonrpc: '2.0', id, result });
      } catch (err) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error executing ${toolName}: ${err.message}` }],
            isError: true
          }
        });
      }
      return;
    }

    if (!isNotification) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  } catch (err) {
    if (!isNotification) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message || 'Internal error' }
      });
    }
  }
}

let buffer = Buffer.alloc(0);

function processBuffer() {
  while (buffer.length > 0) {
    const str = buffer.toString('utf8');
    if (str.startsWith('Content-Length:')) {
      useContentLength = true;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.subarray(0, headerEnd).toString('utf8');
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(match[1]);
      const total = headerEnd + 4 + len;
      if (buffer.length < total) return;
      const body = buffer.subarray(headerEnd + 4, total).toString('utf8');
      buffer = buffer.subarray(total);
      try {
        const parsed = JSON.parse(body);
        void handleRequest(parsed);
      } catch (err) {
        process.stderr.write(`[gemini-omnimodal] JSON parse error: ${err.message}\n`);
      }
      continue;
    }

    const nl = buffer.indexOf('\n');
    if (nl === -1) return;
    const line = buffer.subarray(0, nl).toString('utf8').trim();
    buffer = buffer.subarray(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      void handleRequest(parsed);
    } catch (err) {
      process.stderr.write(`[gemini-omnimodal] Line parse error: ${err.message}\n`);
    }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  processBuffer();
});

process.stdin.on('error', (err) => {
  process.stderr.write(`[gemini-omnimodal] stdin error: ${err.message}\n`);
});

process.stdin.resume();
