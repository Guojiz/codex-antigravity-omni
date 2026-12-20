#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const skipDoctor = args.has('--skip-doctor');
const noPatch = args.has('--no-patch');

function runNode(script, extraArgs = []) {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', script), ...extraArgs], {
    stdio: 'inherit'
  });
}

function tryRestartLaunchAgent() {
  if (process.platform !== 'darwin') return false;
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'io.github.leefeee.antigravity-gateway.plist');
  if (!fs.existsSync(plist)) return false;
  try {
    const uid = process.getuid();
    execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/io.github.leefeee.antigravity-gateway`], { stdio: 'inherit' });
    return true;
  } catch {
    return false;
  }
}

async function waitForGateway(timeoutMs = 12000) {
  const baseUrl = String(process.env.ANTIGRAVITY_GATEWAY_URL || 'http://127.0.0.1:9897').replace(/\/+$/, '');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1500) });
      if (res.ok || res.status === 401) return true;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function main() {
  console.log('=== Codex Antigravity Omni Installer ===\n');

  if (!noPatch) {
    console.log('[1/4] Applying local Antigravity Gateway omni-modal patch...');
    runNode('patch-gateway.mjs', ['--apply']);
  } else {
    console.log('[1/4] Skipping gateway patch (--no-patch).');
  }

  console.log('\n[2/4] Configuring Codex model catalog & gemini-omnimodal MCP...');
  runNode('setup-codex.mjs');

  let needsManualRestart = false;
  if (!noPatch) {
    console.log('\n[3/4] Restarting local Antigravity Gateway...');
    const restarted = tryRestartLaunchAgent();
    if (!restarted) {
      needsManualRestart = true;
      console.log('Note: Could not auto-restart via macOS LaunchAgent. Please restart `antigravity-gateway` manually, then run `npm run doctor`.');
    } else {
      const up = await waitForGateway();
      if (!up) {
        console.error('ERROR: Gateway did not become healthy after restart. Reverting patch...');
        runNode('patch-gateway.mjs', ['--revert']);
        tryRestartLaunchAgent();
        process.exit(1);
      }
      console.log('Gateway restarted and healthy.');
    }
  } else {
    console.log('\n[3/4] Gateway restart skipped (--no-patch).');
  }

  if (!skipDoctor && !needsManualRestart) {
    console.log('\n[4/4] Running live end-to-end verification (doctor)...\n');
    runNode('doctor.mjs');
  } else if (needsManualRestart) {
    console.log('\n[4/4] Skipping doctor until you restart `antigravity-gateway`. After restarting, run `npm run doctor`.');
  } else {
    console.log('\n[4/4] Doctor skipped (--skip-doctor).');
  }
}

main().catch((err) => {
  console.error('Install failed:', err.message);
  process.exit(1);
});
