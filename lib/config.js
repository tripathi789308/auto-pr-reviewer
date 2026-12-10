const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// Your tokens, settings and review data live here — never inside the app folder,
// so the app can be run from a git clone or with npx and nothing private ends up in the repo.
const DATA_DIR = path.resolve(process.env.AUTO_PR_REVIEWER_HOME || path.join(os.homedir(), '.auto-pr-reviewer'));

// Optional .env: next to the app (git clone) or in the data folder (npx). The first one found per key wins.
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv(path.join(ROOT, '.env'));
loadEnv(path.join(DATA_DIR, '.env'));

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const bool = (k, d) => String(env(k, d)).toLowerCase() === 'true';
const list = (k, d) => String(env(k, d)).split(',').map((s) => s.trim()).filter(Boolean);

// Folder with your local repo clones. Started with `npx auto-pr-reviewer` → the folder you ran it in;
// started from a clone → the folder next to the app. Can be changed on the Setup screen.
const reposRoot = path.resolve(env('REPOS_ROOT', process.env.AUTO_PR_REVIEWER_CWD || path.join(ROOT, '..')));

module.exports = {
  ROOT,
  DATA_DIR,
  port: Number(env('PORT', 4517)),
  // Must match the redirect URIs registered in the GitLab / Atlassian OAuth apps
  publicUrl: env('PUBLIC_URL', `http://localhost:${env('PORT', 4517)}`).replace(/\/+$/, ''),
  openBrowser: bool('OPEN_BROWSER', 'true'),
  dataFile: path.resolve(DATA_DIR, env('DATA_FILE', 'state.json')),

  gitlab: {
    url: env('GITLAB_URL', 'https://gitlab.com').replace(/\/+$/, ''),
    token: env('GITLAB_TOKEN', ''), // optional: personal access token instead of Connect
    oauthClientId: env('GITLAB_OAUTH_CLIENT_ID', ''),
    oauthClientSecret: env('GITLAB_OAUTH_CLIENT_SECRET', ''), // only for confidential apps
    groupPrefix: env('GITLAB_GROUP', ''), // only MRs whose project path starts with this
  },
  atlassian: {
    clientId: env('ATLASSIAN_CLIENT_ID', ''),
    clientSecret: env('ATLASSIAN_CLIENT_SECRET', ''),
    authUrl: env('ATLASSIAN_AUTH_URL', 'https://auth.atlassian.com').replace(/\/+$/, ''),
    apiUrl: env('ATLASSIAN_API_URL', 'https://api.atlassian.com').replace(/\/+$/, ''),
  },
  jira: {
    url: env('JIRA_URL', '').replace(/\/+$/, ''),
    email: env('JIRA_EMAIL', ''),
    token: env('JIRA_API_TOKEN', ''),
    projectKeys: list('JIRA_PROJECT_KEYS', ''), // e.g. STRM,PLAY — set on the Setup screen
  },

  reposRoot,
  syncIntervalMin: Number(env('SYNC_INTERVAL_MIN', 3)),

  review: {
    auto: bool('AUTO_REVIEW', 'true'),
    reviewDrafts: bool('REVIEW_DRAFTS', 'false'),
    concurrency: Number(env('REVIEW_CONCURRENCY', 1)),
    timeoutMin: Number(env('REVIEW_TIMEOUT_MIN', 30)),
    claudeBin: env('CLAUDE_BIN', 'claude'),
    model: env('CLAUDE_MODEL', ''),
    skillName: env('SKILL_NAME', 'code-review'),
    skillSource: 'bundled', // 'bundled' (claude-plugin/skills) | 'personal' (~/.claude/skills) — chosen on the Setup screen
    skillFile: path.resolve(ROOT, env('SKILL_FILE', 'claude-plugin/skills/code-review/SKILL.md')),
    allowedTools: env(
      'CLAUDE_ALLOWED_TOOLS',
      'Read,Grep,Glob,Skill,Task,Agent,Bash(git:*),Bash(nl:*),Bash(sed:*),Bash(grep:*),Bash(cat:*),Bash(head:*),Bash(tail:*),Bash(wc:*),Bash(ls:*),Bash(find:*),mcp__atlassian'
    ),
  },

  summary: {
    auto: bool('AUTO_SUMMARY', 'true'),
    model: env('SUMMARY_MODEL', 'haiku'),
    claudeBin: env('CLAUDE_BIN', 'claude'),
  },

  notify: {
    desktop: bool('DESKTOP_NOTIFICATIONS', 'true'), // native macOS notifications from the server
  },
};
