// Credentials entered in the app's Setup screen, stored locally in data/settings.json (only readable by you).
// Values saved here win over .env; .env still works as a fallback (handy for scripted installs).
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const os = require('os');

const PLUGIN_SKILLS = path.join(__dirname, '..', 'claude-plugin', 'skills');
const PERSONAL_SKILLS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills');

function readSkill(dir, source) {
  const file = path.join(dir, 'SKILL.md');
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const fm = (txt.match(/^---\s*\n([\s\S]*?)\n---/) || [])[1] || '';
    const field = (k) => { const m = fm.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')); return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''; };
    const name = field('name') || path.basename(dir);
    return { id: `${source}:${name}`, name, source, description: field('description').slice(0, 300), file };
  } catch {
    return null;
  }
}

function listSkills() {
  const out = [];
  for (const [root, source] of [[PLUGIN_SKILLS, 'bundled'], [PERSONAL_SKILLS, 'personal']]) {
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()); } catch {}
    for (const d of dirs) { const s = readSkill(path.join(root, d.name), source); if (s) out.push(s); }
  }
  return out;
}

const FIELDS = {
  gitlabToken: ['gitlab', 'token'],
  jiraUrl: ['jira', 'url'],
  jiraEmail: ['jira', 'email'],
  jiraToken: ['jira', 'token'],
};

class Settings {
  constructor(cfg) {
    this.cfg = cfg;
    this.file = path.join(path.dirname(cfg.dataFile), 'settings.json');
    this.env = {
      gitlabToken: cfg.gitlab.token,
      jiraUrl: cfg.jira.url,
      jiraEmail: cfg.jira.email,
      jiraToken: cfg.jira.token,
      claudeBin: cfg.review.claudeBin,
      skillName: cfg.review.skillName,
      skillFile: cfg.review.skillFile,
      reposRoot: cfg.reposRoot,
      gitlabUrl: cfg.gitlab.url,
      gitlabGroup: cfg.gitlab.groupPrefix,
      jiraProjectKeys: (cfg.jira.projectKeys || []).join(','),
    };
    this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.apply();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    this.apply();
  }

  // Push effective values into the live config object every module reads from
  apply() {
    for (const [k, [sec, key]] of Object.entries(FIELDS)) this.cfg[sec][key] = (this.data[k] ?? this.env[k] ?? '').replace(/\/+$/, (m) => (k === 'jiraUrl' ? '' : m));
    // which skill does the AI review (default: the bundled code-review)
    const skill = this.data.reviewSkill && listSkills().find((s) => s.id === this.data.reviewSkill);
    if (skill) Object.assign(this.cfg.review, { skillName: skill.name, skillFile: skill.file, skillSource: skill.source });
    else Object.assign(this.cfg.review, { skillName: this.env.skillName, skillFile: this.env.skillFile, skillSource: 'bundled' });
    // workspace: where your clones are, which GitLab, which group and Jira projects
    const pick = (k) => this.data[k] ?? this.env[k] ?? '';
    this.cfg.reposRoot = path.resolve(pick('reposRoot') || this.env.reposRoot);
    this.cfg.gitlab.url = (pick('gitlabUrl') || 'https://gitlab.com').replace(/\/+$/, '');
    this.cfg.gitlab.groupPrefix = pick('gitlabGroup').replace(/^\/+|\/+$/g, '');
    this.cfg.jira.projectKeys = pick('jiraProjectKeys').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
    const bin = this.data.claudeBin || this.env.claudeBin || 'claude';
    this.cfg.review.claudeBin = bin;
    this.cfg.summary.claudeBin = bin;
  }

  source(k) {
    if (this.data[k]) return 'app';
    if (this.env[k]) return 'env';
    return null;
  }

  set(values) {
    for (const [k, v] of Object.entries(values)) {
      if (v === null || v === '') delete this.data[k];
      else this.data[k] = String(v).trim();
    }
    this.save();
  }

  // ------------------------------------------------------------- health checks
  // Each returns { ok, checks: [{ label, ok, warn?, detail }], info }. ok = every required check passed.

  async healthGitlab(token) {
    const base = this.cfg.gitlab.url + '/api/v4';
    const h = { 'PRIVATE-TOKEN': token };
    const checks = [];
    const add = (label, ok, detail = '', warn = false) => checks.push({ label, ok, warn, detail });
    const get = async (p) => {
      const r = await fetch(base + p, { headers: h });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const done = (info = null) => ({ ok: checks.every((c) => c.ok || c.warn), checks, info });

    // 1. token valid + who am I
    let me;
    try {
      const r = await get('/user');
      if (r.status === 401) { add('Token is valid', false, 'GitLab says this token is invalid or expired. Create a new one and paste it again.'); return done(); }
      if (r.status === 403 && /granular/.test(JSON.stringify(r.body))) { add('Token type', false, 'This is a fine-grained token. Create a classic (legacy) personal access token with the "api" scope instead — see the steps.'); return done(); }
      if (r.status !== 200) { add('Token is valid', false, `GitLab answered ${r.status}: ${r.body.message || r.body.error || 'unknown error'}`); return done(); }
      me = r.body;
      add('Token is valid', true, `Signed in as ${me.name} (@${me.username})`);
    } catch (e) {
      add('Reach GitLab', false, `Couldn't reach ${this.cfg.gitlab.url}: ${e.message}`);
      return done();
    }

    // 2. scopes + expiry
    let scopes = null, expiresAt = null;
    const t = await get('/personal_access_tokens/self').catch(() => null);
    if (t?.status === 200) { scopes = t.body.scopes || []; expiresAt = t.body.expires_at || null; }
    if (scopes) {
      if (scopes.includes('api')) add('Permissions', true, `Scopes: ${scopes.join(', ')} — can read MRs and post comments`);
      else if (scopes.includes('read_api')) add('Permissions', false, `Scopes: ${scopes.join(', ')} — can read, but posting comments will fail. Add the "api" scope.`, true);
      else add('Permissions', false, `Scopes: ${scopes.join(', ') || 'none'} — needs "api".`);
    } else add('Permissions', true, 'Could not read the token scopes (fine for some token types)', true);
    if (expiresAt) {
      const days = Math.round((new Date(expiresAt) - Date.now()) / 86400000);
      add('Expiry', days > 0, days > 0 ? `Expires ${expiresAt} (${days} days)` : `Expired on ${expiresAt}`, days > 0 && days <= 14);
    }

    // 3. can it find review requests and open one?
    const mrs = await get(`/merge_requests?scope=all&state=opened&reviewer_username=${encodeURIComponent(me.username)}&per_page=5`).catch((e) => ({ status: 0, body: { message: e.message } }));
    if (mrs.status !== 200) add('Read your review requests', false, `GitLab answered ${mrs.status}: ${mrs.body.message || ''}`);
    else {
      add('Read your review requests', true, `${mrs.body.length}${mrs.body.length === 5 ? '+' : ''} open MR(s) waiting for your review`);
      const m = mrs.body[0];
      if (m) {
        const d = await get(`/projects/${m.project_id}/merge_requests/${m.iid}/discussions?per_page=1`).catch(() => ({ status: 0 }));
        add('Open an MR (diffs & comments)', d.status === 200, d.status === 200 ? `Read !${m.iid} in ${(m.references?.full || '').split('!')[0]}` : `GitLab answered ${d.status} reading !${m.iid}`);
      }
    }
    return done({ user: { id: me.id, username: me.username, name: me.name, avatar: me.avatar_url }, scopes, expiresAt, canPost: !scopes || scopes.includes('api') });
  }

  async healthJira(url, email, token) {
    const checks = [];
    const add = (label, ok, detail = '', warn = false) => checks.push({ label, ok, warn, detail });
    const done = (info = null) => ({ ok: checks.every((c) => c.ok || c.warn), checks, info });
    if (!/^(https:\/\/[^/]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(url)) { add('Jira site address', false, 'Should look like https://streaming-platform.atlassian.net'); return done(); }
    const h = { Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'), Accept: 'application/json' };
    let me;
    try {
      const r = await fetch(url + '/rest/api/3/myself', { headers: h });
      if (r.status === 401 || r.status === 403) { add('Email + API token', false, 'Jira rejected them. Use the email you log in to Jira with, and paste the whole token (no spaces).'); return done(); }
      if (r.status === 404) { add('Jira site address', false, 'No Jira found at that address. Check the site URL.'); return done(); }
      if (!r.ok) { add('Email + API token', false, `Jira answered ${r.status}`); return done(); }
      me = await r.json();
      add('Email + API token', true, `Signed in as ${me.displayName}`);
    } catch (e) {
      add('Reach Jira', false, `Couldn't reach ${url}: ${e.message}`);
      return done();
    }
    // can it read tickets in the configured projects?
    const keys = this.cfg.jira.projectKeys || [];
    // Jira Cloud rejects unbounded JQL, so always restrict by date (and by project when known)
    const jql = `${keys.length ? `project in (${keys.join(',')}) AND ` : ''}updated >= -90d ORDER BY updated DESC`;
    try {
      let r = await fetch(`${url}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=1&fields=summary`, { headers: h });
      if (r.status === 404) r = await fetch(`${url}/rest/api/3/search?jql=${encodeURIComponent(jql)}&maxResults=1&fields=summary`, { headers: h });
      const j = await r.json().catch(() => ({}));
      const issue = j.issues?.[0];
      if (r.ok && issue) add('Read tickets', true, `Read ${issue.key}: ${issue.fields?.summary || ''}`.slice(0, 120));
      else if (r.ok) add('Read tickets', false, `No tickets visible${keys.length ? ` in ${keys.join(', ')}` : ''} — check you have access to that Jira project.`, true);
      else add('Read tickets', false, `Jira answered ${r.status}: ${(j.errorMessages || []).join(' ')}`);
    } catch (e) {
      add('Read tickets', false, e.message);
    }
    return done({ user: { name: me.displayName, email: me.emailAddress, avatar: me.avatarUrls?.['48x48'] } });
  }

  claudeVersion(bin = this.cfg.review.claudeBin) {
    return new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 15000 }, (err, stdout) => {
        if (err) return resolve({ ok: false, error: err.code === 'ENOENT' ? `"${bin}" was not found. Install Claude Code, or set the full path to it.` : err.message });
        resolve({ ok: true, version: String(stdout).trim() });
      });
    });
  }

  // Tiny real prompt: proves the CLI is installed AND signed in. Costs a fraction of a cent.
  claudeTest(bin = this.cfg.review.claudeBin) {
    return new Promise((resolve) => {
      const child = spawn(bin, ['-p', '--output-format', 'json', '--model', this.cfg.summary.model || 'haiku', '--tools', '', '--strict-mcp-config'], { cwd: os.tmpdir(), env: process.env });
      let out = '', err = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), 60000);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        try {
          const j = JSON.parse(out);
          if (j.is_error) return resolve({ ok: false, error: j.result || 'Claude returned an error' });
          resolve({ ok: true, reply: String(j.result || '').slice(0, 80) });
        } catch {
          const msg = (err || out).trim().slice(-400);
          resolve({ ok: false, error: /log ?in|auth|credential|api key/i.test(msg) ? `Claude Code isn't signed in. Run "claude" in a terminal and log in, then test again. (${msg})` : msg || `exit code ${code}` });
        }
      });
      child.stdin.end('Reply with just: OK');
    });
  }
}

Settings.listSkills = listSkills;
Settings.PERSONAL_SKILLS = PERSONAL_SKILLS;
module.exports = Settings;
