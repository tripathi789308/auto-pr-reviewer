#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const cfg = require('./lib/config');
const GitLab = require('./lib/gitlab');
const Jira = require('./lib/jira');
const Store = require('./lib/store');
const notify = require('./lib/notify');
const { scanRepos } = require('./lib/repos');
const { Reviewer } = require('./lib/reviewer');
const Auth = require('./lib/auth');
const Summarizer = require('./lib/summarizer');

const Settings = require('./lib/settings');

const settings = new Settings(cfg); // tokens from the Setup screen override .env
const auth = new Auth(cfg);
let claudeStatus = { ok: null };
const checkClaude = async () => {
  claudeStatus = { ...claudeStatus, ...(await settings.claudeVersion()), checkedAt: Date.now() };
  if (claudeStatus.ok) await checkClaudeAuth();
  return claudeStatus;
};

// ---- Claude Code sign-in (so an expired login can be fixed from the app)
const AUTH_ERR = /authenticat|oauth|not logged in|log ?in again|\/login|invalid api key|credential|unauthori[sz]ed/i;
const { spawn: spawnProc, execFile: execFileProc } = require('child_process');

function checkClaudeAuth() {
  return new Promise((resolve) => {
    execFileProc(cfg.review.claudeBin, ['auth', 'status', '--json'], { timeout: 20000 }, (err, stdout) => {
      try {
        const j = JSON.parse(stdout);
        claudeStatus = { ...claudeStatus, signedIn: Boolean(j.loggedIn), account: j.email || j.emailAddress || j.account?.email || null, authMethod: j.authMethod || null, loginExpiresAt: j.loginExpiresAt || null };
      } catch {
        // older Claude Code without `auth status`: leave signedIn as it was
      }
      resolve(claudeStatus);
    });
  });
}

let login = null; // { proc, url, state: 'waiting'|'done'|'failed', output, startedAt }

function startClaudeLogin() {
  if (login?.state === 'waiting' && login.proc && !login.proc.killed) return login;
  const proc = spawnProc(cfg.review.claudeBin, ['auth', 'login'], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  login = { proc, url: null, state: 'waiting', output: '', startedAt: Date.now() };
  const onData = (d) => {
    login.output = (login.output + d).slice(-4000);
    const m = login.output.match(/https:\/\/\S+/);
    if (m && !login.url) login.url = m[0];
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  const timer = setTimeout(() => proc.kill('SIGTERM'), 10 * 60_000);
  proc.on('error', (e) => { login.state = 'failed'; login.output += `\n${e.message}`; });
  proc.on('close', async () => {
    clearTimeout(timer);
    await checkClaudeAuth();
    login.state = claudeStatus.signedIn ? 'done' : 'failed';
    if (login.state === 'done') {
      claudeStatus.testError = null;
      const n = retryAuthFailures();
      login.retried = n;
      if (n && cfg.notify.desktop) notify('Claude Code signed in', `Re-running ${n} review${n === 1 ? '' : 's'} that failed while signed out`);
    }
  });
  return login;
}

function authFailedKeys() {
  return Object.entries(S.reviews).filter(([k, r]) => r.status === 'error' && AUTH_ERR.test(r.error || '') && S.mrs[k]?.active).map(([k]) => k);
}
function retryAuthFailures() {
  const keys = authFailedKeys();
  for (const k of keys) reviewer.enqueue(k, { force: true });
  for (const [k, s] of Object.entries(S.summaries || {})) if (s.status === 'error' && AUTH_ERR.test(s.error || '')) summarizer.enqueue(k, { force: true });
  return keys.length;
}
const gl = new GitLab(cfg.gitlab, () => auth.gitlabHeaders());
const jira = new Jira(cfg.jira, () => auth.jiraTarget());
const store = new Store(cfg.dataFile);
const S = store.data;
S.summaries = S.summaries || {};
S.removed = S.removed || {}; // key -> when it was removed (so the browser drops it too)

// A merged MR has nothing left to review: drop it from the app completely
function removeMr(key) {
  reviewer.cancel(key);
  delete S.mrs[key];
  delete S.reviews[key];
  delete S.summaries[key];
  S.removed[key] = Date.now();
}
let repos = scanRepos(cfg.reposRoot);
const JIRA_TTL = 10 * 60_000;
S.jira = S.jira || {};

async function ticket(key, { fresh = false } = {}) {
  const c = S.jira[key];
  if (c && !fresh && !c.unavailable && Date.now() - (c.fetchedAt || 0) < JIRA_TTL) return c;
  try {
    S.jira[key] = await jira.issue(key);
  } catch (e) {
    S.jira[key] = { key, url: jira.browseUrl(key), unavailable: e.message, fetchedAt: Date.now() };
  }
  return S.jira[key];
}

const reviewer = new Reviewer(cfg.review, store, {
  getRepoDir: (mr) => repos[mr.projectPath.toLowerCase()] || null,
  getTickets: (mr) => Promise.all(mr.jiraKeys.map((k) => ticket(k))),
});

const summarizer = new Summarizer(cfg.summary, store, {
  getTickets: (mr) => Promise.all(mr.jiraKeys.map((k) => ticket(k))),
});

reviewer.on('finished', (key) => {
  const mr = S.mrs[key];
  const r = S.reviews[key];
  if (!mr || !r || !cfg.notify.desktop) return;
  if (r.status === 'done') {
    const f = r.result?.findings || [];
    const n = (s) => f.filter((x) => x.severity === s).length;
    notify('AI review ready', mr.title, `${mr.repoName} !${mr.iid} · ${n('Bug')} bugs, ${n('Risk')} risks, ${n('Nit')} nits`);
  } else if (r.status === 'error') {
    if (AUTH_ERR.test(r.error || '')) {
      const wasSignedIn = claudeStatus.signedIn !== false;
      claudeStatus = { ...claudeStatus, signedIn: false, testError: r.error };
      if (wasSignedIn) notify('Claude Code is signed out', 'Open Auto PR Reviewer and press “Sign in to Claude”.');
    } else notify('AI review failed', mr.title, `${mr.repoName} !${mr.iid}`);
  }
});

// ---------------------------------------------------------------- sync

let syncing = null;
function sync() {
  if (!syncing) syncing = doSync().finally(() => (syncing = null));
  return syncing;
}

async function doSync() {
  if (!auth.status().gitlab.connected) return;
  try {
    if (!S.me) {
      const u = await gl.me();
      S.me = { id: u.id, username: u.username, name: u.name, avatar: u.avatar_url };
    }
    repos = scanRepos(cfg.reposRoot);
    const list = await gl.reviewRequests(S.me.username);
    const seen = new Set();
    const fresh = [];

    for (const m of list) {
      const projectPath = (m.references?.full || '').split('!')[0] || m.web_url.split('/-/')[0].replace(/^https?:\/\/[^/]+\//, '');
      if (cfg.gitlab.groupPrefix && !projectPath.startsWith(cfg.gitlab.groupPrefix)) continue;
      const key = `${m.project_id}-${m.iid}`;
      seen.add(key);
      const prev = S.mrs[key];

      let approvedByMe = prev?.approvedByMe || false;
      if (!prev || prev.updatedAt !== m.updated_at) {
        try {
          const a = await gl.approvals(m.project_id, m.iid);
          approvedByMe = (a.approved_by || []).some((x) => x.user?.id === S.me.id);
        } catch {}
      }

      const jiraKeys = jira.extractKeys(m.title, m.source_branch, m.description);
      const mr = {
        key,
        projectId: m.project_id,
        iid: m.iid,
        projectPath,
        repoName: projectPath.split('/').pop(),
        title: m.title,
        description: m.description || '',
        webUrl: m.web_url,
        author: { name: m.author?.name, username: m.author?.username, avatar: m.author?.avatar_url },
        reviewers: (m.reviewers || []).map((r) => ({ name: r.name, username: r.username, avatar: r.avatar_url })),
        sourceBranch: m.source_branch,
        targetBranch: m.target_branch,
        sha: m.sha,
        draft: Boolean(m.draft || m.work_in_progress),
        state: m.state,
        mergeStatus: m.detailed_merge_status || m.merge_status,
        hasConflicts: Boolean(m.has_conflicts),
        labels: m.labels || [],
        userNotesCount: m.user_notes_count,
        createdAt: m.created_at,
        updatedAt: m.updated_at,
        jiraKeys,
        approvedByMe,
        hasLocalClone: Boolean(repos[projectPath.toLowerCase()]),
        firstSeenAt: prev?.firstSeenAt || Date.now(),
        active: true,
        doneManual: prev?.doneManual || false,
        closedState: null,
      };
      // reopen a manually-done task when new commits arrive
      if (prev && prev.sha !== mr.sha && prev.doneManual) mr.doneManual = false;
      S.mrs[key] = mr;
      if (!prev || !prev.active) fresh.push(mr);

      for (const k of jiraKeys) await ticket(k);
      if (cfg.summary.auto) summarizer.enqueue(key);

      const isDone = mr.approvedByMe || mr.doneManual;
      if (cfg.review.auto && !isDone && (!mr.draft || cfg.review.reviewDrafts)) reviewer.enqueue(key);
    }

    // MRs that left the "review requested" list (merged, closed, or you were removed)
    for (const [key, mr] of Object.entries(S.mrs)) {
      if (seen.has(key) || !mr.active) continue;
      mr.active = false;
      mr.leftAt = Date.now();
      try {
        mr.closedState = (await gl.mr(mr.projectId, mr.iid)).state;
      } catch {
        mr.closedState = 'unknown';
      }
      reviewer.cancel(key);
    }

    // merged → removed (also cleans up MRs that were merged before this rule existed)
    for (const [key, mr] of Object.entries(S.mrs)) if (!mr.active && mr.closedState === 'merged') removeMr(key);
    for (const [key, at] of Object.entries(S.removed)) if (Date.now() - at > 30 * 86400_000) delete S.removed[key];

    // prune old finished tasks
    const cutoff = Date.now() - 30 * 86400_000;
    for (const [key, mr] of Object.entries(S.mrs)) {
      if (!mr.active && (mr.leftAt || 0) < cutoff) {
        delete S.mrs[key];
        delete S.reviews[key];
        delete S.summaries[key];
      }
    }

    const firstRun = !S.lastSync;
    S.lastSync = Date.now();
    S.lastSyncError = null;
    store.save();

    if (cfg.notify.desktop && !firstRun) {
      if (fresh.length === 1) notify('New review request', fresh[0].title, `${fresh[0].author.name} · ${fresh[0].repoName} !${fresh[0].iid}`);
      else if (fresh.length > 1) notify(`${fresh.length} new review requests`, fresh.map((f) => f.title).join(' · '));
    }
    console.log(`[sync] ${new Date().toLocaleTimeString()} — ${seen.size} open review request(s), ${fresh.length} new`);
  } catch (e) {
    S.lastSyncError = e.message;
    store.save();
    console.error('[sync] failed:', e.message);
  }
}

// ---------------------------------------------------------------- settings (Setup screen)

// Re-check every saved credential (on startup and from the "Run health check" button)
async function runHealth() {
  try {
    if (cfg.gitlab.token) {
      const h = await settings.healthGitlab(cfg.gitlab.token);
      settings.data.gitlabInfo = { ...(settings.data.gitlabInfo || {}), ...(h.info || {}), health: h, checkedAt: Date.now() };
    }
    if (cfg.jira.url && cfg.jira.email && cfg.jira.token) {
      const h = await settings.healthJira(cfg.jira.url, cfg.jira.email, cfg.jira.token);
      settings.data.jiraInfo = { ...(settings.data.jiraInfo || {}), ...(h.info || {}), health: h, checkedAt: Date.now() };
    }
    settings.save();
  } catch (e) {
    console.error('[health]', e.message);
  }
  await checkClaude();
}

function settingsView() {
  return {
    gitlab: {
      url: cfg.gitlab.url,
      hasToken: Boolean(cfg.gitlab.token),
      source: settings.source('gitlabToken'),
      ...(settings.data.gitlabInfo || {}),
    },
    jira: {
      url: cfg.jira.url,
      email: cfg.jira.email,
      hasToken: Boolean(cfg.jira.token),
      source: settings.source('jiraToken'),
      ...(settings.data.jiraInfo || {}),
    },
    claude: { bin: cfg.review.claudeBin, binSource: settings.source('claudeBin'), ...claudeStatus },
    skill: {
      current: `${cfg.review.skillSource}:${cfg.review.skillName}`,
      available: Settings.listSkills().map(({ id, name, source, description }) => ({ id, name, source, description })),
      personalDir: Settings.PERSONAL_SKILLS,
    },
    workspace: {
      reposRoot: cfg.reposRoot,
      clones: Object.keys(repos).length,
      gitlabUrl: cfg.gitlab.url,
      gitlabGroup: cfg.gitlab.groupPrefix,
      jiraProjectKeys: cfg.jira.projectKeys.join(','),
      dataDir: cfg.DATA_DIR,
    },
    tokenPageUrl: `${cfg.gitlab.url}/-/user_settings/personal_access_tokens?name=Auto+PR+Reviewer&scopes=api`,
    sso: auth.status(),
  };
}

async function settingsApi(req, res, what, sub) {
  if (req.method === 'GET' && !(what === 'claude' && sub === 'login')) return send(res, 200, settingsView());
  const body = await readBody(req);
  try {
    if (what === 'gitlab') {
      const token = String(body.token || '').trim() || cfg.gitlab.token;
      if (!token) return send(res, 400, { error: 'Paste your GitLab token first.' });
      const health = await settings.healthGitlab(token);
      if (!health.ok) return send(res, 400, { error: 'The token didn’t pass the health check — nothing was saved.', health });
      settings.data.gitlabInfo = { ...health.info, health, checkedAt: Date.now() };
      settings.set({ gitlabToken: token });
      S.me = null;
      sync();
      return send(res, 200, { ...settingsView(), health });
    }
    if (what === 'jira') {
      const url = String(body.url || cfg.jira.url || '').trim().replace(/\/+$/, '');
      const email = String(body.email || cfg.jira.email || '').trim();
      const token = String(body.token || '').trim() || cfg.jira.token;
      if (!url || !email || !token) return send(res, 400, { error: 'Fill in the Jira site, your email and the API token.' });
      const health = await settings.healthJira(url, email, token);
      if (!health.ok) return send(res, 400, { error: 'These details didn’t pass the health check — nothing was saved.', health });
      settings.data.jiraInfo = { ...health.info, health, checkedAt: Date.now() };
      settings.set({ jiraUrl: url, jiraEmail: email, jiraToken: token });
      for (const k of Object.keys(S.jira)) delete S.jira[k];
      sync();
      return send(res, 200, { ...settingsView(), health });
    }
    if (what === 'workspace') {
      let root = String(body.reposRoot || '').trim().replace(/^~(?=$|\/)/, require('os').homedir());
      if (!root || !path.isAbsolute(root)) return send(res, 400, { error: 'Give the full path of the folder with your repo clones, e.g. /Users/you/projects or ~/projects.' });
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return send(res, 400, { error: `Folder not found: ${root}` });
      const gitlabUrl = String(body.gitlabUrl || 'https://gitlab.com').trim().replace(/\/+$/, '');
      if (!/^https?:\/\/[^/]+/.test(gitlabUrl)) return send(res, 400, { error: 'GitLab URL should look like https://gitlab.com or https://gitlab.streaming-platform.dev' });
      const keys = String(body.jiraProjectKeys || '').toUpperCase().replace(/[^A-Z0-9,]/g, '');
      const urlChanged = gitlabUrl !== cfg.gitlab.url;
      settings.set({ reposRoot: root, gitlabUrl, gitlabGroup: String(body.gitlabGroup || '').trim(), jiraProjectKeys: keys });
      repos = scanRepos(cfg.reposRoot);
      if (urlChanged) S.me = null;
      sync();
      return send(res, 200, settingsView());
    }
    if (what === 'claude' && sub === 'login') {
      if (req.method === 'POST' && body.code) {
        if (login?.state !== 'waiting') return send(res, 400, { error: 'No sign-in is in progress. Press “Sign in to Claude” again.' });
        login.proc.stdin.write(String(body.code).trim() + '\n');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && body.cancel) {
        login?.proc?.kill('SIGTERM');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST') {
        startClaudeLogin();
        for (let i = 0; i < 30 && login.state === 'waiting' && !login.url; i++) await new Promise((r) => setTimeout(r, 100)); // wait for the sign-in link
      }
      return send(res, 200, { state: login?.state || 'idle', url: login?.url || null, retried: login?.retried || 0, account: claudeStatus.account || null, hint: login?.state === 'failed' ? login.output.slice(-400) : null });
    }
    if (what === 'claude' && sub === 'retry') {
      return send(res, 200, { retried: retryAuthFailures() });
    }
    if (what === 'claude' && sub === 'test') {
      await checkClaude();
      const test = claudeStatus.ok ? await settings.claudeTest() : { ok: false, error: claudeStatus.error };
      claudeStatus = { ...claudeStatus, signedIn: test.ok, testError: test.ok ? null : test.error, testedAt: Date.now() };
      return send(res, test.ok ? 200 : 400, { ...settingsView(), test, error: test.ok ? null : test.error });
    }
    if (what === 'health') {
      await runHealth();
      return send(res, 200, settingsView());
    }
    if (what === 'claude') {
      const bin = String(body.bin || '').trim();
      settings.set({ claudeBin: bin && bin !== 'claude' ? bin : null });
      await checkClaude();
      return send(res, 200, settingsView());
    }
    if (what === 'skill') {
      const s = Settings.listSkills().find((x) => x.id === body.id);
      if (!s) return send(res, 400, { error: 'That skill was not found.' });
      settings.set({ reviewSkill: s.id === 'bundled:code-review' ? null : s.id });
      return send(res, 200, settingsView());
    }
    if (what === 'remove') {
      if (body.which === 'gitlab') { delete settings.data.gitlabInfo; settings.set({ gitlabToken: null }); S.me = null; }
      if (body.which === 'jira') { delete settings.data.jiraInfo; settings.set({ jiraToken: null, jiraEmail: null }); }
      store.save();
      return send(res, 200, settingsView());
    }
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  send(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------- posting comments

function diffRows(text) {
  const rows = [];
  let o = 0, n = 0;
  const lines = String(text || '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) { o = +m[1]; n = +m[2]; continue; }
    if (line.startsWith('+')) rows.push({ t: 'add', n: n++ });
    else if (line.startsWith('-')) rows.push({ t: 'del', o: o++ });
    else if (!line.startsWith('\\')) rows.push({ t: 'ctx', o: o++, n: n++ });
  }
  return rows;
}

const samePath = (a, b) => a && b && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a));

/**
 * Is a finding / comment about `path:line` (as of commit `baseSha`) still current at the MR's latest commit?
 * status: 'fresh'   – no newer commits, or they didn't touch this file
 *         'moved'   – newer commits changed the file, but not these lines (newLine = where the line is now)
 *         'changed' – newer commits changed these lines (likely already addressed)
 *         'unknown' – couldn't compare (e.g. force-push); codeFound tells whether the quoted code still exists
 */
async function checkStale(mr, { path: file, line, lineEnd, code, baseSha }) {
  const live = await gl.mr(mr.projectId, mr.iid);
  const head = live.sha;
  const short = (s) => String(s || '').slice(0, 8);
  const out = { headSha: head, baseSha, status: 'fresh', newLine: line || null, commits: [], codeFound: null, message: '' };
  if (!baseSha || !file || !line || baseSha === head) return out;

  const start = Number(line), end = Number(lineEnd || line);
  let fileDiff = null;
  try {
    const c = await gl.compare(mr.projectId, baseSha, head);
    out.commits = (c.commits || []).map((x) => ({ id: x.short_id, title: x.title, author: x.author_name, at: x.created_at })).reverse();
    fileDiff = (c.diffs || []).find((d) => samePath(d.old_path, file) || samePath(d.new_path, file)) || null;
    if (!fileDiff) {
      out.message = `${out.commits.length} newer commit(s), but none of them touch ${file}.`;
      return out;
    }
    // which old lines were removed/replaced, and where new lines were inserted
    const rows = [];
    let o = 0, n = 0;
    for (const l of String(fileDiff.diff || '').split('\n')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      if (m) { o = +m[1]; n = +m[2]; continue; }
      if (l.startsWith('+')) rows.push({ t: 'add', o, n: n++ });
      else if (l.startsWith('-')) rows.push({ t: 'del', o: o++, n });
      else if (!l.startsWith('\\') && l !== '') rows.push({ t: 'ctx', o: o++, n: n++ });
    }
    const touched = rows.some((r) => (r.t === 'del' && r.o >= start - 1 && r.o <= end + 1) || (r.t === 'add' && r.o >= start && r.o <= end + 1));
    // where does the line sit now?
    let delta = 0;
    for (const r of rows) {
      if (r.o >= start) break;
      if (r.t === 'add') delta++;
      else if (r.t === 'del') delta--;
    }
    out.newLine = start + delta;
    out.status = touched ? 'changed' : out.newLine !== start ? 'moved' : 'fresh';
  } catch (e) {
    out.status = 'unknown';
    out.message = `Couldn't compare ${short(baseSha)} with ${short(head)} (${e.message}).`;
  }

  // does the quoted code still exist at the latest commit?
  const probe = String(code || '').split('\n').map((s) => s.trim()).find((s) => s.length >= 6);
  if (probe) {
    try {
      const text = await gl.rawFile(mr.projectId, (fileDiff && fileDiff.new_path) || file, head);
      const lines = text.split('\n');
      const hits = lines.map((l, i) => (l.includes(probe) ? i + 1 : 0)).filter(Boolean);
      out.codeFound = hits.length > 0;
      if (hits.length) out.newLine = hits.reduce((a, b) => (Math.abs(b - (out.newLine || start)) < Math.abs(a - (out.newLine || start)) ? b : a));
    } catch (e) {
      out.codeFound = e.status === 404 ? false : null; // 404: the file itself is gone
    }
  }

  const n = out.commits.length;
  if (out.status === 'changed') {
    out.message = `${n} newer commit${n === 1 ? '' : 's'} changed ${file} around line ${start}` + (out.codeFound === false ? ', and the quoted code is no longer there. It was probably already fixed.' : '. Check it is still an issue before commenting.');
  } else if (out.status === 'unknown' && out.codeFound === false) {
    out.message += ' The quoted code is no longer in the file; it was probably already fixed.';
  } else if (out.codeFound === false) {
    out.status = 'changed';
    out.message = `The quoted code is no longer in ${file} at the latest commit. It was probably already fixed.`;
  } else if (out.status === 'moved') {
    out.message = `Newer commits moved this code from line ${start} to line ${out.newLine}; the comment will go on line ${out.newLine}.`;
  }
  return out;
}

/** Post a comment: a reply, a comment on a diff line (like GitLab), or a general MR comment. */
async function postComment(mr, { body, path: file, newLine, oldLine, altLine, discussionId }) {
  const noteUrl = (d) => `${mr.webUrl}#note_${(d.notes ? d.notes[d.notes.length - 1] : d).id}`;
  if (discussionId) {
    const note = await gl.reply(mr.projectId, mr.iid, discussionId, body);
    return { ok: true, url: noteUrl(note), placed: 'reply' };
  }
  if (file && (newLine || oldLine)) {
    const live = await gl.mr(mr.projectId, mr.iid);
    const diffs = await cached(`diffs:${mr.key}:${live.sha}`, 10 * 60_000, () => gl.diffs(mr.projectId, mr.iid));
    const d = diffs.find((x) => samePath(x.new_path, file) || samePath(x.old_path, file));
    const rows = d ? diffRows(d.diff) : [];
    const row = newLine
      ? rows.find((r) => r.n === Number(newLine)) || (altLine ? rows.find((r) => r.n === Number(altLine)) : null)
      : rows.find((r) => r.o === Number(oldLine) && r.t !== 'add');
    if (d && row && live.diff_refs) {
      const position = {
        position_type: 'text',
        base_sha: live.diff_refs.base_sha,
        start_sha: live.diff_refs.start_sha,
        head_sha: live.diff_refs.head_sha,
        old_path: d.old_path,
        new_path: d.new_path,
      };
      if (row.n != null) position.new_line = row.n;
      if (row.o != null) position.old_line = row.o;
      try {
        const disc = await gl.createDiscussion(mr.projectId, mr.iid, body, position);
        return { ok: true, url: noteUrl(disc), placed: 'line' };
      } catch (e) {
        if (e.status !== 400) throw e; // 400 = GitLab couldn't place it on that line → general comment below
      }
    }
    // Line isn't part of the diff: post on the MR with the location written in
    const where = `\`${file}${newLine ? `:${newLine}` : oldLine ? `:${oldLine} (old)` : ''}\``;
    const disc = await gl.createDiscussion(mr.projectId, mr.iid, `${where}\n\n${body}`);
    return { ok: true, url: noteUrl(disc), placed: 'general' };
  }
  const disc = await gl.createDiscussion(mr.projectId, mr.iid, file ? `\`${file}\`\n\n${body}` : body);
  return { ok: true, url: noteUrl(disc), placed: 'general' };
}

// ---------------------------------------------------------------- http

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      try {
        resolve(JSON.parse(b || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function slimReview(r) {
  if (!r) return null;
  const f = r.result?.findings || [];
  const count = (s) => f.filter((x) => x.severity === s).length;
  return {
    status: r.status,
    sha: r.sha,
    verdict: r.verdict || r.result?.verdict || null,
    counts: r.counts || { Bug: count('Bug'), Risk: count('Risk'), Nit: count('Nit') },
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    error: r.error,
    lastProgress: r.progress?.[r.progress.length - 1]?.text,
    hasPrevious: Boolean(r.previous),
  };
}

const liveCache = new Map();
async function cached(key, ttl, fn) {
  const c = liveCache.get(key);
  if (c && Date.now() - c.at < ttl) return c.value;
  const value = await fn();
  liveCache.set(key, { at: Date.now(), value });
  return value;
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  if (req.method === 'GET' && parts[1] === 'state') {
    const tasks = Object.values(S.mrs).map((mr) => ({
      ...mr,
      description: undefined,
      jira: mr.jiraKeys.map((k) => {
        const t = S.jira[k] || { key: k };
        return { key: k, summary: t.summary, status: t.status, statusCategory: t.statusCategory, type: t.type, typeIcon: t.typeIcon, url: t.url };
      }),
      review: slimReview(S.reviews[mr.key]),
      summary: S.summaries[mr.key] ? { status: S.summaries[mr.key].status, hash: S.summaries[mr.key].hash, error: S.summaries[mr.key].error } : null,
    }));
    // Results the browser hasn't stored in IndexedDB yet
    const outbox = {
      reviews: Object.entries(S.reviews)
        .filter(([, r]) => r.status === 'done' && !r.acked && (r.result || r.report))
        .map(([key, r]) => ({ key, sha: r.sha, result: r.result, report: r.report, parseError: r.parseError, finishedAt: r.finishedAt, startedAt: r.startedAt, costUsd: r.costUsd, durationMs: r.durationMs, verdict: r.verdict, counts: r.counts, skill: r.skill })),
      summaries: Object.values(S.summaries)
        .filter((s) => s.status === 'done' && !s.acked)
        .map((s) => ({ key: s.key, hash: s.hash, ticketWants: s.ticketWants, ticketPoints: s.ticketPoints, mrDoes: s.mrDoes, mrPoints: s.mrPoints, match: s.match, gap: s.gap, gaps: s.gaps, at: s.at })),
    };
    return send(res, 200, {
      me: S.me,
      tasks,
      lastSync: S.lastSync,
      lastSyncError: S.lastSyncError,
      outbox,
      removed: Object.keys(S.removed),
      syncing: Boolean(syncing),
      syncIntervalMin: cfg.syncIntervalMin,
      autoReview: cfg.review.auto,
      connections: auth.status(),
      claude: { ...claudeStatus, authFailed: claudeStatus.signedIn === false ? authFailedKeys().length : 0 },
    });
  }
  if (parts[1] === 'settings') return settingsApi(req, res, parts[2], parts[3]);
  if (req.method === 'POST' && parts[1] === 'ack') {
    // browser saved these in IndexedDB → drop the heavy payloads here
    const body = await readBody(req);
    for (const a of body.reviews || []) {
      const r = S.reviews[a.key];
      if (r && r.sha === a.sha && r.status === 'done') {
        if (!r.counts && r.result) {
          const f = r.result.findings || [];
          r.counts = { Bug: 0, Risk: 0, Nit: 0 };
          f.forEach((x) => { const v = String(x.severity || '').replace(/[^a-z]/gi, '').toLowerCase(); const k = v.startsWith('bug') ? 'Bug' : v.startsWith('risk') ? 'Risk' : v.startsWith('nit') ? 'Nit' : null; if (k) r.counts[k]++; });
        }
        if (!r.verdict && r.result) r.verdict = r.result.verdict || null;
        r.acked = true;
        delete r.result; delete r.report; delete r.progress; delete r.previous;
      }
    }
    for (const a of body.summaries || []) {
      const s = S.summaries[a.key];
      if (s && s.hash === a.hash && s.status === 'done') {
        s.acked = true; // summaries are tiny: keep them as a fallback for other browsers
      }
    }
    store.save();
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && parts[1] === 'sync') {
    await sync();
    return send(res, 200, { ok: true });
  }

  if (parts[1] === 'mr' && parts[2]) {
    const key = parts[2];
    const mr = S.mrs[key];
    if (!mr) return send(res, 404, { error: 'Unknown MR' });
    const action = parts[3];

    if (req.method === 'GET' && !action) {
      const tickets = await Promise.all(mr.jiraKeys.map((k) => ticket(k)));
      let live = null;
      try {
        live = await cached(`mr:${key}`, 60_000, () => gl.mr(mr.projectId, mr.iid));
      } catch {}
      return send(res, 200, {
        mr,
        live: live && {
          pipeline: live.head_pipeline ? { status: live.head_pipeline.status, url: live.head_pipeline.web_url } : null,
          state: live.state,
          changesCount: live.changes_count,
          mergeStatus: live.detailed_merge_status,
          sha: live.sha,
        },
        tickets,
        review: S.reviews[key] || null,
        summary: S.summaries[key]?.status === 'done' ? S.summaries[key] : null,
        repoDir: repos[mr.projectPath.toLowerCase()] || null,
      });
    }
    if (req.method === 'GET' && action === 'changes') {
      try {
        const [diffs, discussions] = await Promise.all([
          cached(`diffs:${key}:${mr.sha}`, 10 * 60_000, () => gl.diffs(mr.projectId, mr.iid)),
          cached(`disc:${key}`, 30_000, () => gl.discussions(mr.projectId, mr.iid)),
        ]);
        return send(res, 200, { diffs, discussions });
      } catch (e) {
        return send(res, 502, { error: e.message });
      }
    }
    if (req.method === 'POST' && action === 'review') {
      repos = scanRepos(cfg.reposRoot);
      mr.hasLocalClone = Boolean(repos[mr.projectPath.toLowerCase()]);
      await Promise.all(mr.jiraKeys.map((k) => ticket(k, { fresh: true })));
      reviewer.cancel(key);
      reviewer.enqueue(key, { force: true });
      summarizer.enqueue(key, { force: true });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && action === 'check') {
      // Before posting: has this code changed in commits pushed after the review (or after the diff you looked at)?
      try {
        return send(res, 200, await checkStale(mr, await readBody(req)));
      } catch (e) {
        return send(res, 502, { error: e.message });
      }
    }
    if (req.method === 'POST' && action === 'comment') {
      const body = await readBody(req);
      if (!String(body.body || '').trim()) return send(res, 400, { error: 'Comment is empty' });
      try {
        return send(res, 200, await postComment(mr, body));
      } catch (e) {
        const msg = [401, 403].includes(e.status)
          ? 'GitLab refused to post: your sign-in can only read. Give the token the "api" scope (or Disconnect and Connect GitLab again), then retry.'
          : e.message;
        return send(res, e.status === 400 ? 400 : 502, { error: msg });
      } finally {
        liveCache.delete(`disc:${key}`);
      }
    }
    if (req.method === 'POST' && action === 'cancel') {
      reviewer.cancel(key);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && action === 'done') {
      const body = await readBody(req);
      mr.doneManual = Boolean(body.done);
      store.save();
      return send(res, 200, { ok: true });
    }
  }
  send(res, 404, { error: 'Not found' });
}

function redirect(res, to) {
  res.writeHead(302, { Location: to });
  res.end();
}

async function authRoute(req, res, url) {
  const [, , provider, step] = url.pathname.split('/'); // /auth/<provider>/<start|callback>
  if (!['gitlab', 'atlassian'].includes(provider)) return send(res, 404, { error: 'Unknown provider' });
  if (step === 'start') {
    const st = auth.status();
    if (provider === 'gitlab' && !st.gitlab.canConnect)
      return redirect(res, '/?auth_error=' + encodeURIComponent('GitLab SSO is not set up: GITLAB_OAUTH_CLIENT_ID is missing in .env (see README).'));
    if (provider === 'atlassian' && !st.jira.canConnect)
      return redirect(res, '/?auth_error=' + encodeURIComponent('Jira SSO is not set up: ATLASSIAN_CLIENT_ID / ATLASSIAN_CLIENT_SECRET are missing in .env (see README).'));
    return redirect(res, auth.startUrl(provider));
  }
  if (step === 'callback') {
    try {
      await auth.callback(provider, url.searchParams);
    } catch (e) {
      return redirect(res, '/?auth_error=' + encodeURIComponent(e.message));
    }
    if (provider === 'gitlab') {
      S.me = null;
      sync();
    } else {
      for (const k of Object.keys(S.jira)) delete S.jira[k];
      sync();
    }
    return redirect(res, `/?connected=${provider}`);
  }
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/auth/')) return await authRoute(req, res, url);
    if (req.method === 'POST' && /^\/api\/auth\/(gitlab|jira)\/disconnect$/.test(url.pathname)) {
      const provider = url.pathname.split('/')[3];
      auth.disconnect(provider);
      if (provider === 'gitlab') S.me = null;
      store.save();
      return send(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

// resume reviews interrupted by a restart
for (const [key, r] of Object.entries(S.reviews)) {
  if (['queued', 'running'].includes(r.status) && S.mrs[key]?.active) {
    r.status = 'interrupted';
    reviewer.enqueue(key, { force: true });
  }
}

server.listen(cfg.port, '127.0.0.1', async () => {
  await checkClaude();
  const link = `http://localhost:${cfg.port}`;
  console.log(`\n  Auto PR Reviewer running at ${link}`);
  console.log(`  Repos root: ${cfg.reposRoot} (${Object.keys(repos).length} clones found)`);
  console.log(`  Your data:  ${cfg.DATA_DIR}`);
  console.log(`  Claude Code: ${claudeStatus.ok ? claudeStatus.version : 'NOT FOUND — ' + claudeStatus.error}`);
  const st = auth.status();
  const src = (k) => ({ app: 'saved in app', env: 'from .env' })[settings.source(k)] || 'SSO';
  console.log(`  GitLab: ${st.gitlab.connected ? `connected (${src('gitlabToken')})` : 'not set up — open the app to add your token'}`);
  if (cfg.jira.email && cfg.jira.token && !cfg.jira.url) console.log('  ⚠ JIRA_EMAIL and JIRA_API_TOKEN are set but JIRA_URL is empty — add JIRA_URL=https://<site>.atlassian.net to .env');
  console.log(`  Jira:   ${st.jira.connected ? `connected (${src('jiraToken')})` : 'not set up — open the app to add your token'} · Auto review: ${cfg.review.auto}\n`);
  runHealth().then(() => {
    const g = settings.data.gitlabInfo?.health, j = settings.data.jiraInfo?.health;
    if (g && !g.ok) console.log('  ⚠ GitLab token failed its health check — open Setup in the app');
    if (j && !j.ok) console.log('  ⚠ Jira details failed their health check — open Setup in the app');
  });
  if (cfg.openBrowser) exec(`${process.platform === 'darwin' ? 'open' : 'xdg-open'} ${link}`, () => {});
  sync();
  setInterval(sync, cfg.syncIntervalMin * 60_000);
});

process.on('SIGINT', () => {
  store.flush();
  process.exit(0);
});
