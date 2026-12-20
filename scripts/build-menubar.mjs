#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SRC_SWIFT = path.join(REPO_ROOT, 'macos', 'AntigravityQuotaBar', 'AntigravityQuotaBar.swift');
const APP_DIR = path.join(REPO_ROOT, 'macos', 'build', 'AntigravityQuotaBar.app');
const MACOS_DIR = path.join(APP_DIR, 'Contents', 'MacOS');
const BIN_PATH = path.join(MACOS_DIR, 'AntigravityQuotaBar');
const PLIST_PATH = path.join(APP_DIR, 'Contents', 'Info.plist');
const LAUNCH_AGENT = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.guojiz.antigravity-quota-bar.plist');

if (process.platform !== 'darwin') {
  console.error('AntigravityQuotaBar is a native macOS Menu Bar app (macOS only).');
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const shouldLaunch = args.has('--launch');
const installAutostart = args.has('--autostart');

fs.mkdirSync(MACOS_DIR, { recursive: true });

try {
  execFileSync('swiftc', ['--version'], { stdio: 'ignore' });
} catch {
  console.error('ERROR: `swiftc` not found. Install Xcode Command Line Tools first: `xcode-select --install`');
  process.exit(1);
}

console.log('Compiling native SwiftUI macOS Menu Bar app...');
execFileSync('swiftc', [
  '-O',
  '-parse-as-library',
  '-framework', 'SwiftUI',
  '-framework', 'AppKit',
  SRC_SWIFT,
  '-o', BIN_PATH
], { stdio: 'inherit' });

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>AntigravityQuotaBar</string>
  <key>CFBundleIdentifier</key>
  <string>com.guojiz.antigravity-quota-bar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>AntigravityQuotaBar</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.4.1</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
fs.writeFileSync(PLIST_PATH, infoPlist, 'utf8');
console.log(`Built: ${APP_DIR}`);

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

if (installAutostart) {
  const agentPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.guojiz.antigravity-quota-bar</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(BIN_PATH)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(LAUNCH_AGENT), { recursive: true });
  fs.writeFileSync(LAUNCH_AGENT, agentPlist, 'utf8');
  console.log(`Installed LaunchAgent for login autostart: ${LAUNCH_AGENT}`);
}

if (shouldLaunch) {
  try { execFileSync('pkill', ['-x', 'AntigravityQuotaBar'], { stdio: 'ignore' }); } catch { /* not running */ }
  execFileSync('open', [APP_DIR], { stdio: 'inherit' });
  console.log('Launched AntigravityQuotaBar in macOS top menu bar!');
}
