#!/usr/bin/env node
const baseUrl = String(process.env.ANTIGRAVITY_GATEWAY_URL || 'http://127.0.0.1:9897').replace(/\/+$/, '');

function fmtShort(sec) {
  if (!sec || sec <= 0) return 'now';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m}m`;
  return `${Math.max(1, m)}m`;
}

try {
  const res = await fetch(`${baseUrl}/v1/codex-usage`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const omni = data.omni || {};
  const gem = (omni.groups || []).find((g) => g.id === 'gemini');
  const b5h = gem?.buckets?.find((b) => b.window === '5h');
  const b7d = gem?.buckets?.find((b) => b.window === 'weekly');
  const p3 = (omni.groups || []).find((g) => g.id === '3p');
  const p35h = p3?.buckets?.find((b) => b.window === '5h');
  const conc = omni.concurrency || {};
  const waitCount = (omni.cooldown_waiters || []).length;

  const parts = [];
  if (b5h) parts.push(`5h:${b5h.remaining_percent.toFixed(0)}%(${fmtShort(b5h.reset_after_seconds)})`);
  if (b7d) parts.push(`7d:${b7d.remaining_percent.toFixed(0)}%(${fmtShort(b7d.reset_after_seconds)})`);
  if (p35h) parts.push(`3P:${p35h.remaining_percent.toFixed(0)}%`);
  parts.push(`slots:${conc.active ?? 0}/${conc.max ?? 12}`);
  if (waitCount > 0) parts.push(`WAIT:${waitCount}`);

  process.stdout.write(`AGY ${parts.join(' · ')}\n`);
} catch {
  process.stdout.write('AGY offline\n');
}
