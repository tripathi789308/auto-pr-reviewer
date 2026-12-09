#!/usr/bin/env node
// auto-pr-reviewer — start the local board, or set it up to start at login (macOS).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (flag('--help') || flag('-h')) {
  console.log(`
  auto-pr-reviewer ${pkg.version}
  ${pkg.description}

  Usage
    auto-pr-reviewer                   start the board at http://localhost:4517
    auto-pr-reviewer --repos <folder>  folder with your local repo clones (default: where you run it)
    auto-pr-reviewer --port <n>        use another port
    auto-pr-reviewer --no-open         don't open the browser
    auto-pr-reviewer autostart         macOS: start automatically at login (and restart if it stops)
    auto-pr-reviewer autostart --remove

  Your tokens and data live in ${path.join(os.homedir(), '.auto-pr-reviewer')}
`);
  process.exit(0);
}
if (flag('--version') || flag('-v')) {
  console.log(pkg.version);
  process.exit(0);
}

// ------------------------------------------------------------------ autostart (macOS launchd)
const LABEL = 'com.auto-pr-reviewer';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const DATA_DIR = path.resolve(process.env.AUTO_PR_REVIEWER_HOME || path.join(os.homedir(), '.auto-pr-reviewer'));

function launchctl(...a) {
  try {
    execFileSync('launchctl', a, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

if (args[0] === 'autostart') {
  if (process.platform !== 'darwin') {
    console.error('autostart is only available on macOS. On Linux, run auto-pr-reviewer from a systemd user service or your desktop autostart.');
    process.exit(1);
  }
  const uid = process.getuid();
  launchctl('bootout', `gui/${uid}/${LABEL}`);
  if (flag('--remove')) {
    if (fs.existsSync(PLIST)) fs.unlinkSync(PLIST);
    console.log('Auto PR Reviewer will no longer start at login.');
    process.exit(0);
  }
  if (/[\\/]_npx[\\/]/.test(__dirname)) {
    console.error('You are running from the npx cache, which can be cleared at any time.\nInstall it first, then run autostart again:\n\n  npm install -g auto-pr-reviewer\n  auto-pr-reviewer autostart\n');
    process.exit(1);
  }
  const repos = path.resolve(value('--repos') || process.env.REPOS_ROOT || (path.resolve(process.cwd()) === path.resolve(ROOT) ? path.join(ROOT, '..') : process.cwd()));
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const logDir = path.join(DATA_DIR, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(process.execPath)}</string>
    <string>${esc(path.join(__dirname, 'auto-pr-reviewer.js'))}</string>
    <string>--no-open</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(process.env.PATH)}</string>
    <key>REPOS_ROOT</key><string>${esc(repos)}</string>
    ${value('--port') ? `<key>PORT</key><string>${esc(value('--port'))}</string>` : ''}
  </dict>
  <key>WorkingDirectory</key><string>${esc(repos)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(path.join(logDir, 'server.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(logDir, 'server.log'))}</string>
</dict>
</plist>
`;
  fs.writeFileSync(PLIST, plist);
  const ok = launchctl('bootstrap', `gui/${uid}`, PLIST) || launchctl('load', '-w', PLIST);
  console.log(ok
    ? `✓ Auto PR Reviewer now starts at login and is running: http://localhost:${value('--port') || process.env.PORT || 4517}\n  Repos folder: ${repos}\n  Logs: ${path.join(logDir, 'server.log')}\n  Undo with: auto-pr-reviewer autostart --remove`
    : `Wrote ${PLIST}, but launchctl could not start it. Try: launchctl load -w "${PLIST}"`);
  process.exit(ok ? 0 : 1);
}

// ------------------------------------------------------------------ start the server
if (value('--port')) process.env.PORT = value('--port');
if (flag('--no-open')) process.env.OPEN_BROWSER = 'false';
if (value('--repos')) process.env.REPOS_ROOT = path.resolve(value('--repos'));
// Run from anywhere other than the app folder (npx, global install) → that folder holds your clones
if (path.resolve(process.cwd()) !== path.resolve(ROOT)) process.env.AUTO_PR_REVIEWER_CWD = process.cwd();

require('../server.js');
