/* Auto PR Reviewer — board + Jira-style MR popup */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const md = (s) => {
  if (!s) return '';
  if (window.marked && window.DOMPurify) return DOMPurify.sanitize(marked.parse(String(s), { gfm: true, breaks: true }));
  return `<p style="white-space:pre-wrap">${esc(s)}</p>`;
};
const safeHtml = (h) => (window.DOMPurify ? DOMPurify.sanitize(h) : esc(String(h).replace(/<[^>]+>/g, ' ')));
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
const initials = (n) => String(n || '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
const avatar = (p, cls = '') =>
  p?.avatar
    ? `<img class="avatar ${cls}" src="${esc(p.avatar)}" alt="" title="${esc(p.name)}" onerror="this.outerHTML='<span class=&quot;avatar ${cls} initials&quot;>${esc(initials(p.name))}</span>'">`
    : `<span class="avatar ${cls} initials" title="${esc(p?.name)}">${esc(initials(p?.name))}</span>`;
const api = async (p, opts = {}) => {
  const r = await fetch(p, { ...opts, headers: { 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};

const VERDICT = {
  approve: ['green', 'Looks good'],
  approve_with_nits: ['blue', 'Approve with nits'],
  changes_requested: ['red', 'Changes requested'],
};
const STEPS = ['Business logic', 'Leakage', 'Coding standards', 'Security', 'Error tolerance', 'Auditing'];

let state = null;
let known = null; // Map key -> review status, for notifications
let openKey = null;
let detail = null;
let changes = null;
let activeTab = 'overview';
let pollTimer = null;
let boardTasks = []; // from IndexedDB (includes MRs the server has already forgotten)
let local = { current: null, previous: null, summary: null }; // IndexedDB records for the open MR

// ------------------------------------------------------------------ browser DB sync

async function storeServerState() {
  const now = Date.now();
  // merged MRs: the server dropped them, so drop them from the browser DB too
  const removed = new Set(state.removed || []);
  if (removed.size) {
    const cacheIds = (await DB.all('cache')).map((c) => c.id);
    for (const key of removed) {
      await DB.del('tasks', key).catch(() => {});
      await DB.del('summaries', key).catch(() => {});
      for (const id of cacheIds) if (id === `tickets:${key}` || id.startsWith(`changes:${key}:`)) await DB.del('cache', id).catch(() => {});
    }
  }
  const existing = new Map((await DB.all('tasks')).map((t) => [t.key, t]));
  const live = new Set(state.tasks.map((t) => t.key));
  const rows = state.tasks.map((t) => ({ ...(existing.get(t.key) || {}), ...t, storedAt: now }));
  // MRs the server no longer knows about (pruned, or server data reset) are finished
  for (const [key, t] of existing) if (!live.has(key) && !removed.has(key) && t.active && state.lastSync) rows.push({ ...t, active: false, leftAt: t.leftAt || now });
  if (rows.length) await DB.putMany('tasks', rows);

  const { reviews = [], summaries = [] } = state.outbox || {};
  const byKey = new Map(state.tasks.map((t) => [t.key, t]));
  if (reviews.length) {
    await DB.putMany('reviews', reviews.map((r) => {
      const t = byKey.get(r.key) || existing.get(r.key) || {};
      return { ...r, id: `${r.key}@${r.sha}`, title: t.title, repoName: t.repoName, iid: t.iid, webUrl: t.webUrl };
    }));
  }
  if (summaries.length) await DB.putMany('summaries', summaries);
  if (reviews.length || summaries.length) {
    await api('/api/ack', { method: 'POST', body: JSON.stringify({
      reviews: reviews.map((r) => ({ key: r.key, sha: r.sha })),
      summaries: summaries.map((x) => ({ key: x.key, hash: x.hash })),
    }) }).catch(() => {}); // not acked → server sends them again next time
  }
  await DB.put('meta', { k: 'lastSync', v: state.lastSync });
  boardTasks = withLocalResults(await DB.all('tasks'), await DB.all('reviews'));
}

const sevOf = (x) => { const v = String(x || '').replace(/[^a-z]/gi, '').toLowerCase(); return v.startsWith('bug') ? 'Bug' : v.startsWith('risk') ? 'Risk' : v.startsWith('nit') ? 'Nit' : null; };
function countsOf(rec) {
  const f = rec?.result?.findings;
  if (!Array.isArray(f)) return rec?.counts || { Bug: 0, Risk: 0, Nit: 0 };
  const c = { Bug: 0, Risk: 0, Nit: 0 };
  f.forEach((x) => { const k = sevOf(x.severity); if (k) c[k]++; });
  return c;
}

// Fill each card's verdict + Bug/Risk/Nit counts from the reviews saved in this browser
function withLocalResults(tasks, reviews) {
  const byId = new Map(reviews.map((r) => [r.id, r]));
  const latest = new Map();
  for (const r of reviews) if (!latest.has(r.key) || (r.finishedAt || 0) > (latest.get(r.key).finishedAt || 0)) latest.set(r.key, r);
  return tasks.map((t) => {
    const rec = byId.get(`${t.key}@${t.review?.sha || t.sha}`) || (t.review?.status === 'done' ? null : latest.get(t.key));
    if (!rec?.result && !rec?.counts) return t;
    const counts = countsOf(rec);
    const review = { ...(t.review || { status: 'done', sha: rec.sha }) };
    if (review.status === 'done' || !t.review) Object.assign(review, { verdict: rec.verdict || rec.result?.verdict || review.verdict, counts });
    return { ...t, review };
  });
}

async function loadLocal(key, sha) {
  const recs = (await DB.reviewsFor(key)).sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  local = {
    current: recs.find((r) => r.sha === sha) || null,
    previous: recs.find((r) => r.sha !== sha) || null,
    summary: await DB.get('summaries', key),
  };
  if (!local.summary && detail?.summary) local.summary = detail.summary;
}

async function computeStats() {
  const reviews = await DB.all('reviews');
  const week = Date.now() - 7 * 86400_000;
  const recent = reviews.filter((r) => (r.finishedAt || 0) > week);
  const sum = (s) => recent.reduce((a, r) => a + countsOf(r)[s], 0);
  const times = recent.map((r) => r.durationMs || (r.finishedAt - r.startedAt)).filter((x) => x > 0);
  const avgMs = times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
  const avgMin = avgMs == null ? null : avgMs < 60000 ? '<1' : Math.round(avgMs / 60000);
  const waiting = boardTasks.filter((t) => ['todo', 'ready'].includes(column(t))).length;
  const doneWeek = boardTasks.filter((t) => column(t) === 'done' && new Date(t.leftAt || t.updatedAt).getTime() > week).length;
  return { waiting, reviewed: recent.length, bugs: sum('Bug'), risks: sum('Risk'), avgMin, doneWeek, total: boardTasks.length, allReviews: reviews.length };
}

async function renderStats() {
  const s = await computeStats();
  $('#stats').innerHTML = `
    <div class="kpi"><b>${s.waiting}</b><span>waiting on you</span></div>
    <div class="kpi"><b>${s.reviewed}</b><span>AI reviews · 7 days</span></div>
    <div class="kpi" title="Findings the AI review marked as Bug (most serious), across AI reviews from the last 7 days"><b class="red-t">${s.bugs}</b><span>AI-flagged bugs · 7 days</span></div>
    <div class="kpi" title="Findings the AI review marked as Risk, across AI reviews from the last 7 days"><b class="orange-t">${s.risks}</b><span>AI-flagged risks · 7 days</span></div>
    <div class="kpi"><b>${s.doneWeek}</b><span>done · 7 days</span></div>
    <div class="kpi"><b>${s.avgMin != null ? s.avgMin + 'm' : '—'}</b><span>avg AI review time</span></div>
    <div class="kpi muted-stat"><span>${s.total} MRs · ${s.allReviews} reviews saved in this browser · <a href="#" data-act="export">Export</a></span></div>`;
}

// ------------------------------------------------------------------ board

function column(t) {
  if (!t.active || t.approvedByMe || t.doneManual) return 'done';
  const s = t.review?.status;
  if (s === 'queued' || s === 'running' || s === 'interrupted') return 'reviewing';
  if (s === 'done') return 'ready';
  return 'todo';
}

function cardHtml(t) {
  const r = t.review;
  const j = t.jira[0];
  const isNew = !r && Date.now() - t.firstSeenAt < 86400_000 && column(t) === 'todo';
  let status = '';
  if (r?.status === 'running') status = `<span class="lozenge purple"><span class="spinner"></span> AI reviewing</span>`;
  else if (r?.status === 'queued' || r?.status === 'interrupted') status = `<span class="lozenge">Queued</span>`;
  else if (r?.status === 'error') status = `<span class="lozenge red" title="${esc(r.error)}">Review failed</span>`;
  else if (r?.verdict) status = `<span class="lozenge ${VERDICT[r.verdict]?.[0] || ''}">${esc(VERDICT[r.verdict]?.[1] || r.verdict)}</span>`;
  const counts = r?.status === 'done' && r.counts
    ? `<span class="counts">${['Bug', 'Risk', 'Nit'].filter((s) => r.counts[s]).map((s) => `<span class="sev ${s}" title="${s}s">${r.counts[s]} ${s}</span>`).join('')}</span>`
    : '';
  let doneTag = '';
  if (column(t) === 'done') {
    doneTag = t.approvedByMe ? '<span class="lozenge green">Approved</span>'
      : !t.active ? `<span class="lozenge">${esc(t.closedState || 'closed')}</span>` : '<span class="lozenge">Done</span>';
  }
  return `<div class="card ${isNew ? 'new' : ''}" data-key="${t.key}">
    <div class="card-title">${esc(t.title)}</div>
    <div class="card-meta">
      ${t.draft ? '<span class="lozenge orange">Draft</span>' : ''}
      ${status}${doneTag}${counts}
    </div>
    ${r?.status === 'running' && r.lastProgress ? `<div class="progress-line">${esc(r.lastProgress)}</div>` : ''}
    <div class="card-foot">
      <span class="key">${j ? `${j.typeIcon ? `<img src="${esc(j.typeIcon)}" alt="">` : ''}${esc(j.key)}` : ''}
        <span class="muted">${esc(t.repoName)} !${t.iid}</span></span>
      <span class="person"><span class="muted">${ago(t.updatedAt)}</span>${avatar(t.author, 'sm')}</span>
    </div>
  </div>`;
}

// ---- Author / repo filters (remembered in this browser)
const filt = (() => { try { return JSON.parse(localStorage.getItem('ro-filters')) || {}; } catch { return {}; } })();
const saveFilt = () => { try { localStorage.setItem('ro-filters', JSON.stringify(filt)); } catch {} };

function fillFilters() {
  const opts = (sel, items, all) => {
    const el = $(sel);
    const cur = el.value || (sel === '#fAuthor' ? filt.author : filt.repo) || '';
    el.innerHTML = `<option value="">${all}</option>` + items.map(([v, label, n]) => `<option value="${esc(v)}">${esc(label)} (${n})</option>`).join('');
    el.value = items.some(([v]) => v === cur) ? cur : '';
  };
  const count = (key, label) => {
    const m = new Map();
    for (const t of boardTasks) { const k = key(t); if (!k) continue; const e = m.get(k) || [k, label(t), 0]; e[2]++; m.set(k, e); }
    return [...m.values()].sort((a, b) => a[1].localeCompare(b[1]));
  };
  opts('#fAuthor', count((t) => t.author?.username, (t) => t.author?.name || t.author?.username), 'Everyone');
  opts('#fRepo', count((t) => t.projectPath, (t) => t.repoName), 'All repos');
  filt.author = $('#fAuthor').value; filt.repo = $('#fRepo').value;
  $('#fClear').classList.toggle('hidden', !filt.author && !filt.repo);
}

function renderBoard() {
  fillFilters();
  const q = $('#search').value.trim().toLowerCase();
  const hideDrafts = $('#hideDrafts').checked;
  const cols = { todo: [], reviewing: [], ready: [], done: [] };
  for (const t of boardTasks) {
    if (hideDrafts && t.draft) continue;
    if (!t.active && t.closedState === 'merged') continue; // merged MRs leave the board entirely
    if (filt.author && t.author?.username !== filt.author) continue;
    if (filt.repo && t.projectPath !== filt.repo) continue;
    const hay = [t.title, t.repoName, t.projectPath, t.author?.name, t.sourceBranch, ...t.jira.map((j) => `${j.key} ${j.summary || ''}`)].join(' ').toLowerCase();
    if (q && !hay.includes(q)) continue;
    cols[column(t)].push(t);
  }
  // every lane: newest first, by the time shown on the card (last MR update)
  const byTime = (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  for (const k of Object.keys(cols)) cols[k].sort(byTime);
  cols.done = cols.done.slice(0, 25);
  renderStats();
  const titles = { todo: 'To review', reviewing: 'AI reviewing', ready: 'Ready for you', done: 'Done' };
  const empty = { todo: 'Nothing waiting 🎉', reviewing: 'No reviews running', ready: 'No AI reviews ready yet', done: 'Nothing done yet' };
  $('#board').innerHTML = Object.entries(cols).map(([k, list]) => `
    <section class="column"><h2>${titles[k]} <span class="count">${list.length}</span></h2>
      ${list.map(cardHtml).join('') || `<div class="empty">${empty[k]}</div>`}
    </section>`).join('');
}

function renderTop() {
  $('#syncInfo').textContent = state.syncing ? 'Syncing…' : state.lastSync ? `Synced ${ago(state.lastSync)} · every ${state.syncIntervalMin}m` : 'Not synced yet';
  if (state.me?.avatar) { $('#meAvatar').src = state.me.avatar; $('#meAvatar').title = state.me.name; }
  const b = $('#banner');
  if (state.lastSyncError) { b.textContent = `Sync failed: ${state.lastSyncError}`; b.classList.remove('hidden'); }
  else if (state.claude?.ok && state.claude.signedIn === false) { b.innerHTML = `Claude Code is signed out, so AI reviews can’t run${state.claude.authFailed ? ` (${state.claude.authFailed} failed)` : ''}. <a href="#" data-act="claude-login">Sign in to Claude</a>`; b.classList.remove('hidden'); }
  else if (state.claude?.ok === false) { b.innerHTML = `Claude Code wasn’t found, so AI reviews can’t run. <a href="#" data-act="show-connect">Open Setup</a>`; b.classList.remove('hidden'); }
  else if (!state.connections.jira.connected) { b.innerHTML = 'Jira isn’t set up, so ticket details are missing. <a href="#" data-act="show-connect">Add your Jira token</a>'; b.classList.remove('hidden'); b.style.background = '#fff7d6'; b.style.color = '#7f5f01'; }
  else b.classList.add('hidden');
  if (!state.lastSyncError && b.classList.contains('hidden')) b.removeAttribute('style');
  if (!$('#connect').classList.contains('hidden')) b.classList.add('hidden');
  $('#notifyBtn').classList.toggle('hidden', !('Notification' in window) || Notification.permission === 'granted');
}

function notifyChanges() {
  const next = new Map(state.tasks.map((t) => [t.key, { status: t.review?.status, active: t.active }]));
  if (known && hadSync) {
    for (const t of state.tasks) {
      const prev = known.get(t.key);
      if (t.active && (!prev || !prev.active)) alertUser('New review request', `${t.title}\n${t.author?.name} · ${t.repoName} !${t.iid}`, t.key);
      else if (prev && prev.status !== 'done' && t.review?.status === 'done') {
        const c = t.review.counts;
        alertUser('AI review ready', `${t.title}\n${c.Bug} bugs · ${c.Risk} risks · ${c.Nit} nits`, t.key);
      }
    }
  }
  known = next;
  hadSync = Boolean(state.lastSync);
}
let hadSync = false;

function alertUser(title, body, key) {
  toast(title, body, 9000, () => openTask(key));
  // Only fire a browser notification when the tab isn't focused; the server already sends a native macOS one.
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    const n = new Notification(title, { body, tag: key + title });
    n.onclick = () => { window.focus(); openTask(key); };
  }
}

// ------------------------------------------------------------------ setup screen (tokens + Claude)

let showConnect = false;
let setupOpen = false; // rendered once per opening so typing isn't wiped by the 10s refresh
let setup = null;
const lastHealth = {}; // results of the last Save attempt per section (shown even when it failed)

function healthList(h) {
  if (!h?.checks?.length) return '';
  return `<ul class="health">${h.checks.map((c) => `<li class="${c.ok ? 'ok' : c.warn ? 'warn' : 'bad'}">
    <span class="hi">${c.ok ? '✓' : c.warn ? '!' : '✕'}</span><b>${esc(c.label)}</b> <span>${esc(c.detail || '')}</span></li>`).join('')}</ul>`;
}

function statusBadge(ok, health, source) {
  if (!ok) return '<span class="lozenge">Not set up</span>';
  const bad = health && !health.ok;
  const warn = health && health.ok && health.checks.some((c) => c.warn);
  const src = source === 'env' ? ' <span class="muted" style="display:inline">· from .env file</span>' : '';
  return `<span class="lozenge ${bad ? 'red' : warn ? 'orange' : 'green'}">${bad ? 'Needs attention' : warn ? 'Working, with warnings' : 'Working'}</span>${src}`;
}

const step = (items) => `<ol class="steps">${items.map((x) => `<li>${x}</li>`).join('')}</ol>`;

function setupHtml() {
  const g = setup.gitlab, j = setup.jira, c = setup.claude, sso = setup.sso;
  const gh = lastHealth.gitlab || g.health, jh = lastHealth.jira || j.health;
  const w = setup.workspace || {};
  return `
  <div class="setup-sec">
    <div class="setup-head"><div class="conn-icon" style="background:#44423C">WS</div>
      <div><b>Workspace</b> <span class="muted" style="display:inline">· where your code and projects are</span>
      <div><span class="lozenge ${w.clones ? 'green' : 'orange'}">${w.clones ? `${w.clones} local clone${w.clones === 1 ? '' : 's'} found` : 'No clones found yet'}</span></div></div></div>
    <label class="fld"><span>Folder with your repo clones</span><input id="wsRoot" value="${esc(w.reposRoot || '')}" placeholder="/Users/you/projects"></label>
    <div class="fld-row">
      <label class="fld"><span>GitLab URL</span><input id="wsGitlab" value="${esc(w.gitlabUrl || 'https://gitlab.com')}" placeholder="https://gitlab.com"></label>
      <label class="fld"><span>Only MRs from group (optional)</span><input id="wsGroup" value="${esc(w.gitlabGroup || '')}" placeholder="streaming-platform"></label>
      <label class="fld"><span>Jira project keys (optional)</span><input id="wsKeys" value="${esc(w.jiraProjectKeys || '')}" placeholder="STRM,PLAY"></label>
    </div>
    <div class="setup-actions"><button class="btn" data-save="workspace">Save</button><span class="save-msg" id="msg-workspace"></span></div>
    <div class="muted" style="margin-top:8px">The AI review runs inside your local clone of each repo; folders are searched 3 levels deep. Your tokens and review data are kept in <code>${esc(w.dataDir || '~/.auto-pr-reviewer')}</code>.</div>
  </div>

  <div class="setup-sec">
    <div class="setup-head"><div class="conn-icon" style="background:#6b4fbb">GL</div>
      <div><b>GitLab</b> <span class="muted" style="display:inline">· required</span><div>${statusBadge(g.hasToken, g.health, g.source)}</div></div></div>
    <label class="fld"><span>Personal access token</span>
      <input type="password" id="glToken" autocomplete="off" placeholder="${g.hasToken ? '•••••••• saved — paste a new one to replace it' : 'glpat-…'}"></label>
    <div class="setup-actions"><button class="btn" data-save="gitlab">Save &amp; check</button>
      ${g.source === 'app' ? '<button class="btn subtle" data-remove="gitlab">Remove</button>' : ''}
      ${sso.gitlab.canConnect && !g.hasToken ? '<a href="/auth/gitlab/start" class="muted">or sign in with SSO</a>' : ''}
      <span class="save-msg" id="msg-gitlab"></span></div>
    <div id="health-gitlab">${healthList(gh)}</div>
    <details ${g.hasToken ? '' : 'open'}><summary>How do I get a GitLab token?</summary>
      ${step([
        `Open <a href="${esc(setup.tokenPageUrl)}" target="_blank">GitLab → Edit profile → Access tokens ↗</a> (this link pre-fills the name and scope).`,
        'Click <b>Add new token</b>. If GitLab offers two kinds, pick the <b>legacy / classic personal access token</b>, not "fine-grained".',
        'Name: <code>Auto PR Reviewer</code>. Expiration date: anything up to a year.',
        'Scopes: tick <b><code>api</code></b>. It lets the app read your merge requests and post the comments you choose to send.',
        'Click <b>Create personal access token</b> and copy it (starts with <code>glpat-</code>). GitLab shows it only once.',
        'Paste it above and press <b>Save &amp; check</b>.',
      ])}</details>
  </div>

  <div class="setup-sec">
    <div class="setup-head"><div class="conn-icon" style="background:#1868db">J</div>
      <div><b>Jira</b> <span class="muted" style="display:inline">· recommended, for ticket summaries</span><div>${statusBadge(j.hasToken && j.email && j.url, j.health, j.source)}</div></div></div>
    <div class="fld-row">
      <label class="fld"><span>Jira site</span><input id="jiraUrl" value="${esc(j.url || '')}" placeholder="https://streaming-platform.atlassian.net"></label>
      <label class="fld"><span>Your Jira email</span><input id="jiraEmail" type="email" value="${esc(j.email || '')}" placeholder="you@streaming-platform.dev"></label>
    </div>
    <label class="fld"><span>API token</span><input type="password" id="jiraToken" autocomplete="off" placeholder="${j.hasToken ? '•••••••• saved — paste a new one to replace it' : 'ATATT…'}"></label>
    <div class="setup-actions"><button class="btn" data-save="jira">Save &amp; check</button>
      ${j.source === 'app' ? '<button class="btn subtle" data-remove="jira">Remove</button>' : ''}
      ${sso.jira.canConnect && !j.hasToken ? '<a href="/auth/atlassian/start" class="muted">or sign in with SSO</a>' : ''}
      <span class="save-msg" id="msg-jira"></span></div>
    <div id="health-jira">${healthList(jh)}</div>
    <details ${j.hasToken ? '' : 'open'}><summary>How do I get a Jira API token?</summary>
      ${step([
        'Open <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank">Atlassian account → Security → API tokens ↗</a>.',
        'Click <b>Create API token</b> (the plain one, not "Create API token with scopes").',
        'Name: <code>Auto PR Reviewer</code>, pick an expiry date, then <b>Create</b>.',
        'Click <b>Copy</b>. Atlassian shows it only once.',
        'Email = the address you log in to Jira with. Site = the address in your browser when you use Jira, e.g. <code>https://streaming-platform.atlassian.net</code>.',
        'Fill in all three above and press <b>Save &amp; check</b>.',
      ])}</details>
  </div>

  <div class="setup-sec">
    <div class="setup-head"><div class="conn-icon" style="background:#d97757">AI</div>
      <div><b>Claude Code</b> <span class="muted" style="display:inline">· runs the AI reviews on your own Claude account</span>
      <div>${c.ok ? `<span class="lozenge ${c.signedIn === false ? 'red' : c.signedIn ? 'green' : 'blue'}">${c.signedIn === false ? 'Not signed in' : c.signedIn ? 'Working' : 'Installed'}</span> <span class="muted" style="display:inline">${esc(c.version || '')}${c.account ? ' · ' + esc(c.account) : ''}</span>`
          : c.ok === false ? '<span class="lozenge red">Not found</span>' : '<span class="lozenge">Checking…</span>'}</div></div></div>
    <label class="fld"><span>Command or full path</span><input id="claudeBin" value="${esc(c.bin || 'claude')}" placeholder="claude"></label>
    <div class="setup-actions"><button class="btn subtle" data-save="claude">Save path</button><button class="btn" data-claude-test>Check sign-in</button><button class="btn subtle" data-act="claude-login">Sign in again</button>
      <span class="save-msg" id="msg-claude"></span></div>
    ${c.ok === false ? `<div class="conn-setup">${esc(c.error || '')}</div>` : ''}
    ${c.testError ? `<div class="conn-setup">${esc(c.testError)}</div>` : ''}
    <details ${c.ok ? '' : 'open'}><summary>How do I set up Claude Code?</summary>
      ${step([
        'Install it: <code>npm install -g @anthropic-ai/claude-code</code> (or the installer from claude.com/claude-code).',
        'Open a terminal, run <code>claude</code> once and log in with your own Claude account.',
        'Come back here and press <b>Check sign-in</b>. It sends one tiny test message.',
        'If the app can’t find it, run <code>which claude</code> in a terminal and paste that path above.',
      ])}</details>
  </div>

  ${skillSectionHtml()}`;
}

function skillSectionHtml() {
  const sk = setup.skill;
  if (!sk) return '';
  const cur = sk.available.find((x) => x.id === sk.current) || sk.available.find((x) => x.id === 'bundled:code-review');
  const opt = (x) => `<option value="${esc(x.id)}" ${x.id === cur?.id ? 'selected' : ''}>${esc(x.name)}</option>`;
  const bundled = sk.available.filter((x) => x.source === 'bundled');
  const personal = sk.available.filter((x) => x.source === 'personal');
  return `<div class="setup-sec">
    <div class="setup-head"><div class="conn-icon" style="background:#6e5dc6">SK</div>
      <div><b>Code review skill</b> <span class="muted" style="display:inline">· the Claude skill the AI review follows</span>
      <div><span class="lozenge purple">${esc(cur ? cur.name : sk.current)}</span> <span class="muted" style="display:inline">${cur?.source === 'personal' ? 'your own skill' : 'bundled with the app'}</span></div></div></div>
    <label class="fld"><span>Skill</span><select id="skillSel">
      <optgroup label="Bundled with the app (same for the whole team)">${bundled.map(opt).join('')}</optgroup>
      ${personal.length ? `<optgroup label="Your own skills (~/.claude/skills)">${personal.map(opt).join('')}</optgroup>` : ''}
    </select></label>
    <div class="muted" id="skillDesc" style="margin:-4px 0 10px">${esc(cur?.description || '')}</div>
    <div class="setup-actions"><button class="btn" data-save-skill>Use this skill</button><span class="save-msg" id="msg-skill"></span></div>
    <details><summary>How do I use my own review skill?</summary>
      ${step([
        `Put it in your personal skills folder: <code>${esc(sk.personalDir)}/&lt;skill-name&gt;/SKILL.md</code> (any skill you already use in Claude Code is there).`,
        'Reopen ⚙ Setup. It appears under <b>Your own skills</b>; pick it and press <b>Use this skill</b>.',
        'New reviews use it right away. Press <b>Re-run AI review</b> on an MR to redo an old one.',
        'Your skill can review however it likes. The app adds one instruction at the end: finish with a small JSON block (summary, verdict, findings with severity Bug/Risk/Nit and file:line). That’s what fills the board, the inline diff comments and the counters.',
        'To share a skill with the whole team instead, add its folder to <code>claude-plugin/skills/</code> in this app and commit it.',
      ])}</details>
  </div>`;
}

async function loadSetup() {
  setup = await api('/api/settings');
  $('#setupBody').innerHTML = setupHtml();
  updateSetupFoot();
}

function updateSetupFoot() {
  const ok = state?.connections?.gitlab?.connected;
  $('#connDone').disabled = !ok;
  $('#connHint').textContent = ok ? '' : 'Add a working GitLab token to continue.';
}

// ------------------------------------------------------------------ Claude Code sign-in
let loginPoll = null;

function loginHtml(st) {
  if (st.state === 'done') {
    return `<h2>✓ Claude Code is signed in</h2>
      <p>${st.account ? `Signed in as <b>${esc(st.account)}</b>. ` : ''}${st.retried ? `Re-running ${st.retried} review${st.retried === 1 ? '' : 's'} that failed while you were signed out.` : 'AI reviews can run again.'}</p>
      <div class="login-actions"><button class="btn" data-login-close>Done</button></div>`;
  }
  return `<h2>Sign in to Claude Code</h2>
    <p class="muted-lg">AI reviews run with your Claude Code login, and it has expired. Sign in again with your Claude account.</p>
    <ol class="steps">
      <li>A Claude sign-in page ${st.url ? 'has opened in your browser' : 'is opening in your browser'}. ${st.url ? `If it didn’t, <a href="${esc(st.url)}" target="_blank" rel="noopener">open it here ↗</a>.` : '<span class="spinner"></span>'}</li>
      <li>Sign in and press <b>Authorize</b>.</li>
      <li>This window updates by itself. If the page shows a <b>code</b> instead, paste it here:</li>
    </ol>
    <div class="login-code"><input id="loginCode" placeholder="Paste the code from the Claude page" autocomplete="off"><button class="btn" data-login-code>Submit code</button></div>
    ${st.state === 'failed' ? `<div class="conn-setup">Sign-in didn’t finish. ${esc(st.hint || '')} <a href="#" data-act="claude-login">Try again</a></div>` : '<div class="muted login-wait"><span class="spinner"></span> Waiting for you to sign in…</div>'}
    <div class="login-actions"><button class="btn subtle" data-login-cancel>Cancel</button></div>`;
}

async function openClaudeLogin() {
  $('#claudeLogin').classList.remove('hidden');
  $('#claudeLoginCard').innerHTML = '<div style="padding:30px;text-align:center"><span class="spinner"></span></div>';
  let st = await api('/api/settings/claude/login', { method: 'POST', body: '{}' });
  $('#claudeLoginCard').innerHTML = loginHtml(st);
  clearInterval(loginPoll);
  loginPoll = setInterval(async () => {
    const s = await api('/api/settings/claude/login').catch(() => null);
    if (!s) return;
    const changed = s.state !== st.state || s.url !== st.url;
    st = s;
    if (changed && !document.activeElement?.matches?.('#loginCode')) $('#claudeLoginCard').innerHTML = loginHtml(st);
    if (st.state === 'done') { $('#claudeLoginCard').innerHTML = loginHtml(st); clearInterval(loginPoll); refresh(); if (openKey) loadDetail(); }
    if (st.state === 'failed') clearInterval(loginPoll);
  }, 2000);
}

function closeClaudeLogin() {
  clearInterval(loginPoll);
  $('#claudeLogin').classList.add('hidden');
}

function renderConnect() {
  const st = state.connections;
  if (!st.gitlab.connected) showConnect = true; // stays open until "Go to board", so Jira/Claude can be set up too
  const on = showConnect;
  $('#connect').classList.toggle('hidden', !on);
  $('#main').classList.toggle('hidden', on);
  if (on && !setupOpen) { setupOpen = true; loadSetup().catch((e) => ($('#setupBody').innerHTML = `<div class="callout red">${esc(e.message)}</div>`)); }
  if (!on) setupOpen = false;
  if (on) updateSetupFoot();
}

async function saveSetup(which, btn) {
  const msg = $(`#msg-${which}`);
  const body = which === 'gitlab' ? { token: $('#glToken').value }
    : which === 'jira' ? { url: $('#jiraUrl').value, email: $('#jiraEmail').value, token: $('#jiraToken').value }
    : which === 'workspace' ? { reposRoot: $('#wsRoot').value, gitlabUrl: $('#wsGitlab').value, gitlabGroup: $('#wsGroup').value, jiraProjectKeys: $('#wsKeys').value }
    : { bin: $('#claudeBin').value };
  btn.disabled = true;
  msg.className = 'save-msg'; msg.innerHTML = '<span class="spinner"></span> Checking…';
  try {
    const r = await fetch(`/api/settings/${which}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    lastHealth[which] = j.health || null;
    if (!r.ok) throw Object.assign(new Error(j.error || 'Failed'), { data: j });
    setup = j;
    $('#setupBody').innerHTML = setupHtml();
    const m = $(`#msg-${which}`);
    const warn = j.health?.checks?.some((c) => c.warn);
    m.className = `save-msg ${warn ? 'warn' : 'ok'}`;
    m.textContent = which === 'workspace' ? `✓ Saved — ${j.workspace.clones} local clone${j.workspace.clones === 1 ? '' : 's'} found` : which === 'claude' ? (j.claude.ok ? '✓ Found ' + j.claude.version : '') : warn ? '✓ Saved — works, see the warnings below' : '✓ Saved — all checks passed';
    await refresh();
  } catch (e) {
    // keep what the user typed; just show which checks failed
    if (e.data?.health && $(`#health-${which}`)) $(`#health-${which}`).innerHTML = healthList(e.data.health);
    const m = $(`#msg-${which}`);
    m.className = 'save-msg bad'; m.textContent = '✕ ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

function handleAuthRedirect() {
  const q = new URLSearchParams(location.search);
  if (q.get('connected')) toast(`${q.get('connected') === 'gitlab' ? 'GitLab' : 'Jira'} connected`, q.get('connected') === 'gitlab' ? 'Fetching your review requests…' : 'Ticket details will load on the next sync.');
  if (q.get('auth_error')) toast('Couldn’t connect', q.get('auth_error'), 15000);
  if (q.has('connected') || q.has('auth_error')) history.replaceState(null, '', location.pathname + location.hash);
}

function toast(title, body, ms = 9000, onClick) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<b>${esc(title)}</b>${esc(body).replace(/\n/g, '<br>')}`;
  el.onclick = () => { onClick?.(); el.remove(); };
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

async function refresh() {
  try {
    state = await api('/api/state');
    await storeServerState();
    renderConnect();
    renderTop();
    renderBoard();
    notifyChanges();
    document.title = (() => {
      const n = boardTasks.filter((t) => ['todo', 'ready'].includes(column(t))).length;
      return n ? `(${n}) Auto PR Reviewer` : 'Auto PR Reviewer';
    })();
  } catch (e) {
    $('#syncInfo').textContent = 'Server unreachable';
  }
}

// ------------------------------------------------------------------ modal

async function openTask(key, tab) {
  openKey = key;
  activeTab = tab || 'overview';
  changes = null;
  $('#modal').classList.remove('hidden');
  $('#modalCard').innerHTML = '<div style="padding:40px;text-align:center"><span class="spinner"></span></div>';
  history.replaceState(null, '', `#${key}`);
  await loadDetail();
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    const s = detail?.review?.status;
    if (openKey && ['queued', 'running', 'interrupted'].includes(s)) {
      await loadDetail(true);
    }
  }, 3000);
}

function closeModal() {
  openKey = null;
  detail = null;
  clearInterval(pollTimer);
  $('#modal').classList.add('hidden');
  history.replaceState(null, '', location.pathname);
}

async function loadDetail(quiet) {
  try {
    const key = openKey;
    const d = await api(`/api/mr/${key}`);
    if (key !== openKey) return;
    detail = { ...(detail || {}), summary: d.summary };
    await loadLocal(key, d.mr.sha);
    if (d.summary && !(await DB.get('summaries', key))) DB.put('summaries', d.summary).catch(() => {});
    if (d.tickets?.length) DB.put('cache', { id: `tickets:${key}`, at: Date.now(), value: d.tickets }).catch(() => {});
    const prevStatus = detail?.review?.status;
    detail = d;
    if (prevStatus && prevStatus !== 'done' && d.review?.status === 'done') {
      await refresh(); // pulls the new result into IndexedDB
      await loadLocal(key, d.mr.sha);
    }
    if (!quiet || prevStatus !== d.review?.status) renderModal();
    else renderProgressOnly();
  } catch (e) {
    $('#modalCard').innerHTML = `<div style="padding:40px">Could not load: ${esc(e.message)}</div>`;
  }
}

// The finished review to show: this commit's (IndexedDB), else the latest older one, else the server copy not yet stored.
function reviewRec() {
  if (local.current) return local.current;
  if (detail?.review?.status === 'done' && (detail.review.result || detail.review.report)) return detail.review;
  return local.previous;
}
function findings() {
  return reviewRec()?.result?.findings || [];
}

function renderModal() {
  const { mr, tickets, review, live } = detail;
  const f = findings();
  const scroll = $('.modal')?.scrollTop;
  $('#modalCard').innerHTML = `
    <div class="m-top">
      <div class="crumbs">
        <span>${esc(mr.projectPath)}</span><span>/</span><a href="${esc(mr.webUrl)}" target="_blank">!${mr.iid}</a>
        ${tickets.map((t) => `<span>·</span><a class="key" href="${esc(t.url || '#')}" target="_blank">${t.typeIcon ? `<img src="${esc(t.typeIcon)}" alt="">` : ''}${esc(t.key)}</a>`).join('')}
      </div>
      <div class="actions">
        <a class="btn subtle" href="${esc(mr.webUrl)}" target="_blank">Open in GitLab ↗</a>
        <button class="icon-btn" data-act="close" title="Close (Esc)">✕</button>
      </div>
    </div>
    <div class="m-body">
      <div>
        <div class="m-title">${esc(mr.title)}</div>
        <div class="tabs">
          ${tabBtn('overview', 'Overview')}
          ${tabBtn('changes', 'Changes', f.length ? `${f.length} AI` : '')}
          ${tabBtn('review', 'AI review', review?.status === 'running' ? '…' : '')}
          ${tabBtn('discussion', 'GitLab comments', mr.userNotesCount || '')}
        </div>
        <div id="tabBody"></div>
      </div>
      ${sidebar(mr, tickets, review, live)}
    </div>`;
  renderTab();
  if (scroll) $('.modal').scrollTop = scroll;
}

const tabBtn = (id, label, badge) => `<button class="tab ${activeTab === id ? 'active' : ''}" data-tab="${id}">${label}${badge !== '' && badge != null ? ` <span class="badge">${esc(badge)}</span>` : ''}</button>`;

function sidebar(mr, tickets, review, live) {
  const t = tickets[0];
  const pipe = live?.pipeline;
  const pipeColor = { success: 'green', failed: 'red', running: 'blue', pending: 'orange' }[pipe?.status] || '';
  const done = mr.doneManual || mr.approvedByMe || !mr.active;
  return `<aside class="side">
    <h4>Details</h4>
    <div class="field"><span>Author</span><span class="person">${avatar(mr.author, 'sm')} ${esc(mr.author.name)}</span></div>
    <div class="field"><span>Reviewers</span><span class="person">${mr.reviewers.map((r) => avatar(r, 'sm')).join('')}</span></div>
    <div class="field"><span>Branch</span><span><span class="branch">${esc(mr.sourceBranch)}</span> → <span class="branch">${esc(mr.targetBranch)}</span></span></div>
    <div class="field"><span>MR status</span><span>${mr.draft ? '<span class="lozenge orange">Draft</span> ' : ''}<span class="lozenge ${mr.active ? 'blue' : ''}">${esc(live?.state || mr.state)}</span> ${mr.hasConflicts ? '<span class="lozenge red">Conflicts</span>' : ''}</span></div>
    ${pipe ? `<div class="field"><span>Pipeline</span><span><a href="${esc(pipe.url)}" target="_blank"><span class="lozenge ${pipeColor}">${esc(pipe.status)}</span></a></span></div>` : ''}
    <div class="field"><span>You approved</span><span>${mr.approvedByMe ? '<span class="lozenge green">Yes</span>' : '<span class="muted">Not yet</span>'}</span></div>
    ${t ? `
    <div class="field"><span>Jira status</span><span>${t.status ? `<span class="lozenge ${t.statusCategory === 'done' ? 'green' : t.statusCategory === 'indeterminate' ? 'blue' : ''}">${esc(t.status)}</span>` : '<span class="muted">—</span>'}</span></div>
    <div class="field"><span>Type</span><span class="person">${t.typeIcon ? `<img src="${esc(t.typeIcon)}" width="14" alt="">` : ''}${esc(t.type || '—')}</span></div>
    <div class="field"><span>Priority</span><span class="person">${t.priorityIcon ? `<img src="${esc(t.priorityIcon)}" width="14" alt="">` : ''}${esc(t.priority || '—')}</span></div>
    <div class="field"><span>Assignee</span><span class="person">${t.assignee ? `${avatar(t.assignee, 'sm')} ${esc(t.assignee.name)}` : '<span class="muted">Unassigned</span>'}</span></div>
    ${t.parent ? `<div class="field"><span>Parent</span><span><a href="${esc((t.url || '').replace(t.key, t.parent.key))}" target="_blank">${esc(t.parent.key)}</a> ${esc(t.parent.summary || '')}</span></div>` : ''}` : ''}
    <div class="field"><span>Created</span><span>${ago(mr.createdAt)}</span></div>
    <div class="field"><span>Updated</span><span>${ago(mr.updatedAt)}</span></div>
    <div class="field"><span>AI review</span><span>${reviewStatusText(review)}</span></div>
    <div class="side-actions">
      <button class="btn" data-act="rerun">${review?.status === 'running' ? 'Restart AI review' : review ? 'Re-run AI review' : 'Run AI review'}</button>
      ${review?.status === 'running' || review?.status === 'queued' ? '<button class="btn subtle" data-act="cancel">Stop review</button>' : ''}
      <button class="btn subtle" data-act="done">${done && mr.doneManual ? 'Move back to board' : 'Mark as done'}</button>
    </div>
  </aside>`;
}

function reviewStatusText(r) {
  if (!r && local.current) r = { ...local.current, status: 'done' };
  if (!r) return '<span class="muted">Not run</span>';
  if (r.status === 'running') return `<span class="person"><span class="spinner"></span> Running ${ago(r.startedAt).replace(' ago', '')}</span>`;
  if (r.status === 'queued' || r.status === 'interrupted') return 'Queued';
  if (r?.status === 'error') return '<span class="lozenge red">Failed</span>';
  const rec = reviewRec() || r;
  const cost = rec.costUsd ? ` · $${rec.costUsd.toFixed(2)}` : '';
  const skill = rec.skill ? ` · ${esc(rec.skill.split(':').pop())}` : '';
  return `<span class="muted">${ago(r.finishedAt)} · ${esc((r.sha || '').slice(0, 8))}${skill}${cost}</span>`;
}

// The AI review was made on an older commit than the MR's current head
function outdatedBanner() {
  const rec = reviewRec();
  const head = detail?.live?.sha;
  if (!rec?.sha || !head || rec.sha === head) return '';
  const running = ['queued', 'running', 'interrupted'].includes(detail.review?.status);
  return `<div class="callout orange stale-banner"><div class="label">⚠ New commits since this AI review</div>
    The review was made on <code>${esc(rec.sha.slice(0, 8))}</code>; the MR is now at <code>${esc(head.slice(0, 8))}</code>. Some findings may already be fixed.
    Before anything is posted to GitLab, the app checks whether the newer commits changed that code.
    ${running ? '<b>A new review is already running.</b>' : '<a href="#" data-act="rerun">Re-run AI review</a> to review the latest code.'}</div>`;
}

function renderTab() {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === activeTab));
  const el = $('#tabBody');
  if (activeTab === 'overview') el.innerHTML = outdatedBanner() + overviewHtml();
  else if (activeTab === 'review') el.innerHTML = outdatedBanner() + reviewHtml();
  else if (activeTab === 'changes' || activeTab === 'discussion') {
    if (!changes) {
      el.innerHTML = '<div style="padding:30px;text-align:center"><span class="spinner"></span> Loading from GitLab…</div>';
      const key = openKey;
      DB.cached(`changes:${key}:${detail.mr.sha}`, 2 * 60_000, () => api(`/api/mr/${key}/changes`)).then((c) => { if (key === openKey) { changes = c; renderTab(); } })
        .catch((e) => (el.innerHTML = `<div class="callout red">${esc(e.message)}</div>`));
      return;
    }
    el.innerHTML = activeTab === 'changes' ? outdatedBanner() + changesHtml() : discussionHtml();
  }
}

// ---- stale check before posting
async function checkBeforePost(target, code) {
  if (!target?.path || !target.newLine || !target.baseSha) return null;
  try {
    return await api(`/api/mr/${openKey}/check`, { method: 'POST', body: JSON.stringify({ path: target.path, line: target.newLine, lineEnd: target.lineEnd || target.newLine, code: code || '', baseSha: target.baseSha }) });
  } catch {
    return null; // couldn't check: don't block posting
  }
}

function staleWarningHtml(chk, postAttr) {
  const commits = (chk.commits || []).slice(-5);
  return `<div class="stale-warn">
    <div class="stale-title">⚠ ${chk.codeFound === false ? 'This looks already fixed' : 'This code changed after the review'}</div>
    <div>${esc(chk.message)}</div>
    ${commits.length ? `<ul>${commits.map((c) => `<li><code>${esc(c.id)}</code> ${esc(c.title)} <span class="muted">· ${esc(c.author || '')} · ${ago(c.at)}</span></li>`).join('')}</ul>` : ''}
    <div class="stale-actions"><a class="btn sm" href="#" data-act="rerun">Re-run AI review</a>
      <button class="btn sm subtle" ${postAttr}>Post anyway</button>
      <button class="btn sm subtle" data-stale-cancel>Cancel</button></div>
  </div>`;
}

const pendingPost = {}; // finding index -> target confirmed by "Post anyway"

function aiStatusBlock() {
  const r = detail.review;
  if (!r && !reviewRec()) return `<div class="callout"><div class="label">AI review</div>Not run yet. ${detail.mr.draft ? 'Drafts aren’t reviewed automatically.' : ''} <a href="#" data-act="rerun">Run it now</a>.</div>`;
  if (['queued', 'running', 'interrupted'].includes(r?.status)) {
    return `<div class="callout"><div class="label"><span class="spinner"></span> Claude is reviewing with the ${esc((r.skill || 'code-review').split(':').pop())} skill ${r.startedAt ? `· ${ago(r.startedAt).replace(' ago', '')}` : '· queued'}</div>
      <div class="progress-list" id="progress">${(r.progress || []).map((p) => `<div>${esc(p.text)}</div>`).join('') || '<div>Waiting for a free slot…</div>'}</div>
      ${local.previous && !local.current ? '<div class="muted" style="margin-top:6px">New commits were pushed; showing the previous review below until this one finishes.</div>' : ''}</div>`;
  }
  if (r?.status === 'done' && !reviewRec()) return `<div class="callout orange"><div class="label">Review result not in this browser</div>The AI review finished, but its result was saved in a different browser (or this browser's data was cleared). <a href="#" data-act="rerun">Re-run it</a> to see it here.</div>`;
  if (r?.status === 'error') {
    const auth = /authenticat|oauth|not logged in|\/login|invalid api key|credential/i.test(r.error || '');
    return `<div class="callout red"><div class="label">AI review failed</div><div class="mono" style="white-space:pre-wrap">${esc(r.error)}</div>
      ${auth ? '<div style="margin-top:10px"><button class="btn" data-act="claude-login">Sign in to Claude</button> <span class="muted">then the review re-runs by itself</span></div>' : ''}</div>`;
  }
  return '';
}

function renderProgressOnly() {
  const p = $('#progress');
  if (!p) return;
  p.innerHTML = (detail.review.progress || []).map((x) => `<div>${esc(x.text)}</div>`).join('');
  p.scrollTop = p.scrollHeight;
}

function resultOrPrevious() {
  return reviewRec()?.result || null;
}

const pointsHtml = (pts) => (pts?.length ? `<ul class="sum-points">${pts.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '');
const MATCH = { yes: ['green', 'Yes'], partly: ['orange', 'Partly'], no: ['red', 'No'] };

function overviewHtml() {
  const { mr, tickets } = detail;
  const res = resultOrPrevious();
  const sum = local.summary;
  const sumStatus = boardTasks.find((t) => t.key === mr.key)?.summary?.status;
  const pending = !sum && ['queued', 'running'].includes(sumStatus);
  // fall back to the full review's summaries when the quick summary isn't there
  const ticketWants = sum?.ticketWants || res?.ticket_summary?.problem || null;
  const mrDoes = sum?.mrDoes || res?.mr_summary || null;
  const v = res?.verdict && VERDICT[res.verdict];
  const counts = countsOf({ result: res });
  const m = sum?.match && MATCH[sum.match];
  const wait = '<span class="muted"><span class="spinner"></span> Writing a short summary…</span>';

  const ticketLinks = tickets.length
    ? tickets.map((t) => `<a class="ref" href="${esc(t.url || '#')}" target="_blank">
        ${t.typeIcon ? `<img src="${esc(t.typeIcon)}" alt="">` : ''}<b>${esc(t.key)}</b> ${esc(t.summary || '')} ↗</a>
        ${t.status ? `<span class="lozenge ${t.statusCategory === 'done' ? 'green' : 'blue'}">${esc(t.status)}</span>` : ''}`).join('<br>')
    : '<span class="muted">No Jira ticket linked</span>';

  return `
    <div class="summary-card">
      <div class="sum-row">
        <div class="sum-label">What the ticket wants</div>
        <div class="sum-text">${ticketWants ? esc(ticketWants) : pending ? wait : `<span class="muted">${tickets.length ? 'No summary yet' : 'No ticket to summarize'}</span>`}</div>
        ${pointsHtml(sum?.ticketPoints || (!sum && res?.ticket_summary?.must_change) || [])}
        <div class="sum-ref">${ticketLinks}</div>
      </div>
      <div class="sum-row">
        <div class="sum-label">What this MR does</div>
        <div class="sum-text">${mrDoes ? esc(mrDoes) : pending ? wait : '<span class="muted">No summary yet</span>'}</div>
        ${pointsHtml(sum?.mrPoints || [])}
        <div class="sum-ref"><a class="ref" href="${esc(mr.webUrl)}" target="_blank"><b>!${mr.iid}</b> ${esc(mr.title)} ↗</a></div>
      </div>
      ${m ? `<div class="sum-match"><div class="sum-match-head"><span>Covers the ticket?</span> <span class="lozenge ${m[0]}">${m[1]}</span>
        ${sum.gap ? `<span class="muted">${esc(sum.gap)}</span>` : ''}<span class="muted hint">based on the descriptions</span></div>
        ${sum.gaps?.length ? `<ul class="sum-points gaps">${sum.gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>` : ''}</div>` : ''}
    </div>

    ${aiStatusBlock()}
    ${res && v ? `<div class="callout ${v[0] === 'red' ? 'red' : v[0] === 'green' ? 'green' : ''}">
        <div class="label">✦ AI code review</div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="lozenge ${v[0]}">${v[1]}</span>
          ${['Bug', 'Risk', 'Nit'].map((s) => `<span class="sev ${s}">${counts[s]} ${s}</span>`).join('')}
          <span class="muted">${esc(res.verdict_reason || '')}</span>
          <a href="#" data-tab-link="review" style="margin-left:auto">See review →</a></div>
      </div>` : ''}`;
}

function findingCard(f, { showLoc = true, idx, goto = false } = {}) {
  const loc = f.file ? `${f.file}${f.line ? `:${f.line}${f.line_end && f.line_end !== f.line ? `-${f.line_end}` : ''}` : ''}` : '';
  return `<div class="thread ai ${esc(f.severity)}"><div class="note">
    <span class="avatar ai">AI</span>
    <div class="note-main">
      <div class="note-head"><span class="who">Claude</span><span class="handle">code-review</span>
        <span class="sev ${esc(f.severity)}">${esc(f.severity)}</span><span class="lozenge">${esc(f.step || '')}</span>
        ${showLoc && loc ? `<span class="loc">${esc(loc)}</span> ${goto ? `<a class="goto" data-goto="${idx}">Show in diff →</a>` : ''}` : ''}</div>
      ${f.title ? `<div class="note-title">${esc(f.title)}</div>` : ''}
      ${f.code ? `<div class="quote">${esc(f.code)}</div>` : ''}
      <div class="prose">${md(f.body)}</div>
      ${f.suggestion ? `<div class="suggestion"><div>Suggested fix</div><div class="prose">${md(f.suggestion)}</div></div>` : ''}
      ${idx != null ? findingActions(idx) : ''}
    </div></div></div>`;
}

// ------------------------------------------------------------------ posting to GitLab

const postedMem = {}; // `${key}@${sha}:${idx}` -> { url, at }   (mirrors IndexedDB)

function postedFor(idx) {
  const rec = reviewRec();
  if (!rec) return null;
  return rec.posted?.[idx] || postedMem[`${rec.key || detail.mr.key}@${rec.sha}:${idx}`] || null;
}

function findingActions(idx) {
  const p = postedFor(idx);
  return `<div class="note-actions" data-idx="${idx}">
    ${p ? `<span class="posted">✓ Posted on GitLab · <a href="${esc(p.url)}" target="_blank">View</a></span>`
        : `<button class="btn sm" data-post="${idx}">Comment this on GitLab</button>`}
    <button class="btn sm subtle" data-write="${idx}">Write here on GitLab</button>
  </div><div class="editor-slot"></div>`;
}

const lineBtn = (path, n, o) =>
  `<button class="add-note" title="Comment on this line in GitLab" data-line-path="${esc(path)}" data-new="${n ?? ''}" data-old="${o ?? ''}">+</button>`;

function findingToMarkdown(f) {
  return [
    `**${f.severity}** · ${f.step}${f.title ? ` — ${f.title}` : ''}`,
    f.body || '',
    f.suggestion ? `**Suggested fix:**\n\n${f.suggestion}` : '',
  ].filter(Boolean).join('\n\n');
}

function findingTarget(f) {
  if (!f.file) return {};
  return { path: f.file, newLine: f.line_end || f.line || null, altLine: f.line_end && f.line ? f.line : null };
}

function editorHtml(label) {
  return `<div class="gl-editor">
    <div class="gl-tabs"><button class="on" data-etab="write">Write</button><button data-etab="preview">Preview</button>
      <span class="muted gl-where">${esc(label)}</span></div>
    <textarea placeholder="Write a comment or drag your files here…" rows="4"></textarea>
    <div class="prose gl-preview hidden"></div>
    <div class="gl-foot"><span class="muted">Markdown is supported · ⌘/Ctrl+Enter to post</span>
      <span class="gl-error"></span>
      <button class="btn subtle sm" data-ecancel>Cancel</button><button class="btn sm" data-esubmit>Comment</button></div>
  </div>`;
}

// Opens an editor in `slot`; `target` = { path, newLine, oldLine, altLine } | { discussionId } | {}
function openEditor(slot, target, label, onPosted) {
  if (slot.querySelector('.gl-editor')) return slot.querySelector('textarea').focus();
  slot.innerHTML = editorHtml(label);
  const ed = slot.querySelector('.gl-editor');
  const ta = ed.querySelector('textarea');
  ta.focus();
  ed._submit = async () => {
    const text = ta.value.trim();
    if (!text) return ta.focus();
    const btn = ed.querySelector('[data-esubmit]');
    btn.disabled = true;
    ed.querySelector('.gl-error').textContent = '';
    if (!ed.dataset.confirmed) {
      btn.textContent = 'Checking latest commits…';
      const chk = await checkBeforePost(target, '');
      if (chk?.newLine && chk.status !== 'changed') target = { ...target, newLine: chk.newLine, altLine: null };
      if (chk?.status === 'changed') {
        ed.querySelector('.stale-warn')?.remove();
        ed.insertAdjacentHTML('afterbegin', staleWarningHtml(chk, 'data-editor-anyway'));
        btn.disabled = false; btn.textContent = 'Comment';
        return;
      }
    }
    btn.textContent = 'Posting…';
    try {
      const r = await postToGitLab(target, text);
      slot.innerHTML = `<div class="posted" style="padding:6px 0">✓ Posted on GitLab${r.placed === 'general' ? ' (as a general comment — that line isn’t in the diff)' : ''} · <a href="${esc(r.url)}" target="_blank">View</a></div>`;
      onPosted?.(r);
    } catch (e) {
      ed.querySelector('.gl-error').textContent = e.message;
      btn.disabled = false; btn.textContent = 'Comment';
    }
  };
  ed._cancel = () => (slot.innerHTML = '');
}

async function postToGitLab(target, body) {
  const r = await api(`/api/mr/${openKey}/comment`, { method: 'POST', body: JSON.stringify({ ...target, body }) });
  // GitLab comments changed → drop cached discussions so they reload
  changes = null;
  await DB.del('cache', `changes:${openKey}:${detail.mr.sha}`).catch(() => {});
  toast('Posted on GitLab', r.placed === 'general' ? 'Added as a general MR comment.' : 'Comment added to the merge request.');
  return r;
}

async function markPosted(idx, r) {
  const rec = reviewRec();
  if (!rec) return;
  const info = { url: r.url, at: Date.now() };
  postedMem[`${rec.key || detail.mr.key}@${rec.sha}:${idx}`] = info;
  const id = `${detail.mr.key}@${rec.sha}`;
  const stored = await DB.get('reviews', id).catch(() => null);
  if (stored) {
    stored.posted = { ...(stored.posted || {}), [idx]: info };
    await DB.put('reviews', stored);
    if (local.current?.id === id) local.current = stored;
    if (local.previous?.id === id) local.previous = stored;
  }
}

function reviewHtml() {
  const r = reviewRec();
  const res = resultOrPrevious();
  const fs = res?.findings || [];
  const stepsMeta = Object.fromEntries((res?.steps || []).map((s) => [s.step, s.summary]));
  let html = aiStatusBlock();
  if (!res && r?.report) {
    return html + `<div class="callout orange"><div class="label">Raw report</div>${esc(r.parseError || '')}</div><div class="prose" style="margin-top:12px">${md(r.report)}</div>`;
  }
  if (!res) return html;
  html += `<div class="section" style="margin-top:14px"><div class="muted">${esc(res.summary_line || '')}</div></div>`;
  const extraSteps = [...new Set(fs.map((f) => f.step).filter((s) => s && !STEPS.includes(s)))];
  for (const step of [...STEPS, ...extraSteps]) {
    const list = fs.map((f, i) => [f, i]).filter(([f]) => f.step === step);
    html += `<div class="step"><div class="step-head"><b>${esc(step)}</b>
      ${['Bug', 'Risk', 'Nit'].map((s) => { const n = list.filter(([f]) => sevOf(f.severity) === s).length; return n ? `<span class="sev ${s}">${n} ${s}</span>` : ''; }).join('')}
      <span class="s-sum">${esc(stepsMeta[step] || '')}</span></div>
      ${list.length ? `<div class="step-body">${list.map(([f, i]) => findingCard(f, { idx: i, goto: true })).join('')}</div>` : '<div class="step-body none">✓ No findings</div>'}</div>`;
  }
  if (res.fine?.length) html += `<div class="section"><h3>Checked and fine</h3><ul class="prose">${res.fine.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
  if (r?.report) html += `<details class="section"><summary>Full report from the code-review skill</summary><div class="prose" style="margin-top:10px">${md(r.report)}</div></details>`;
  return html;
}

// ---- diff

function parseDiff(text) {
  const rows = [];
  let o = 0, n = 0;
  const lines = String(text || '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) { o = +m[1]; n = +m[2]; }
      rows.push({ t: 'hunk', text: line });
    } else if (line.startsWith('+')) rows.push({ t: 'add', n: n++, text: line.slice(1) });
    else if (line.startsWith('-')) rows.push({ t: 'del', o: o++, text: line.slice(1) });
    else if (line.startsWith('\\')) continue;
    else rows.push({ t: 'ctx', o: o++, n: n++, text: line.slice(1) });
  }
  return rows;
}

const samePath = (a, b) => a && b && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a));

function humanThreads() {
  return (changes?.discussions || []).filter((d) => d.notes?.some((n) => !n.system));
}

function noteHtml(n) {
  return `<div class="note">${avatar({ name: n.author?.name, avatar: n.author?.avatar_url })}
    <div class="note-main"><div class="note-head"><span class="who">${esc(n.author?.name)}</span><span class="handle">@${esc(n.author?.username)}</span><span class="time">· ${ago(n.created_at)}</span>
    ${n.resolved ? '<span class="lozenge green">Resolved</span>' : ''}</div>
    <div class="prose">${md(n.body)}</div></div></div>`;
}
const threadHtml = (d) => `<div class="thread">${d.notes.filter((n) => !n.system).map(noteHtml).join('')}
  <div class="thread-foot"><button class="reply-box" data-reply="${esc(d.id)}">Reply…</button><div class="editor-slot"></div></div></div>`;

function changesHtml() {
  const diffs = changes.diffs || [];
  const fs = findings();
  const threads = humanThreads().filter((d) => d.notes[0]?.position);
  const placed = new Set();
  const onlyCommented = $('#onlyCommented')?.checked;

  const filesHtml = diffs.map((d, fi) => {
    const path = d.new_path || d.old_path;
    const fileFindings = fs.map((f, i) => [f, i]).filter(([f]) => samePath(f.file, path) || samePath(f.file, d.old_path));
    const fileThreads = threads.filter((t) => samePath(t.notes[0].position.new_path, path) || samePath(t.notes[0].position.old_path, d.old_path));
    if (onlyCommented && !fileFindings.length && !fileThreads.length) return '';
    const rows = parseDiff(d.diff);
    const newLines = new Set(rows.filter((r) => r.n != null).map((r) => r.n));
    // anchor: AI finding -> last line of its range that's in the diff, else first
    const anchors = {};
    const unanchored = [];
    for (const [f, i] of fileFindings) {
      const cands = [f.line_end, f.line].filter((x) => x != null);
      const at = cands.find((x) => newLines.has(x));
      if (at != null) (anchors['n' + at] ||= []).push(findingCard(f, { showLoc: false, idx: i }).replace('class="thread', `id="f-${i}" class="thread`));
      else unanchored.push([f, i]);
      placed.add(i);
    }
    for (const t of fileThreads) {
      const p = t.notes[0].position;
      const k = p.new_line != null && newLines.has(p.new_line) ? 'n' + p.new_line : p.old_line != null ? 'o' + p.old_line : null;
      if (k) (anchors[k] ||= []).push(threadHtml(t));
    }
    const adds = rows.filter((r) => r.t === 'add').length, dels = rows.filter((r) => r.t === 'del').length;
    const tooLarge = !d.diff && (d.too_large || d.collapsed || d.generated_file);
    const table = rows.map((r) => {
      let key = null;
      if (r.t === 'del') key = 'o' + r.o; else if (r.n != null) key = 'n' + r.n;
      const notes = key && anchors[key] ? anchors[key] : null;
      if (notes) delete anchors[key];
      const id = r.n != null ? `id="L${fi}-${r.n}"` : '';
      return (r.t === 'hunk'
        ? `<tr class="hunk"><td class="num"></td><td class="num"></td><td class="code">${esc(r.text)}</td></tr>`
        : `<tr class="${r.t}" ${id}><td class="num">${r.t === 'del' ? lineBtn(path, null, r.o) : ''}${r.o ?? ''}</td><td class="num">${r.n != null ? lineBtn(path, r.n, r.t === 'ctx' ? r.o : null) : ''}${r.n ?? ''}</td><td class="code">${r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}${esc(r.text)}</td></tr>`) +
        (notes ? `<tr class="note-row"><td colspan="3">${notes.join('')}</td></tr>` : '');
    }).join('');
    const label = d.new_file ? '<span class="lozenge green">new</span>' : d.deleted_file ? '<span class="lozenge red">deleted</span>' : d.renamed_file ? '<span class="lozenge">renamed</span>' : '';
    const nComments = fileFindings.length + fileThreads.length;
    return `<div class="file ${!nComments && diffs.length > 12 ? 'collapsed' : ''}" data-file="${fi}">
      <div class="file-head" data-toggle="${fi}"><span>▾</span><span class="path">${esc(d.renamed_file ? `${d.old_path} → ${d.new_path}` : path)}</span>${label}
        ${nComments ? `<span class="lozenge purple">💬 ${nComments}</span>` : ''}<span class="stat"><span class="add-c">+${adds}</span> <span class="del-c">-${dels}</span></span></div>
      ${unanchored.length ? `<div class="file-notes"><div class="muted" style="margin-bottom:6px">On lines outside the diff</div>${unanchored.map(([f, i]) => findingCard(f, { idx: i }).replace('class="thread', `id="f-${i}" class="thread`)).join('')}</div>` : ''}
      ${tooLarge ? '<div class="too-large">Diff too large to display — open it in GitLab.</div>' : `<table class="diff-table"><colgroup><col style="width:52px"><col style="width:52px"><col></colgroup>${table}</table>`}
    </div>`;
  }).join('');

  const general = fs.map((f, i) => [f, i]).filter(([, i]) => !placed.has(i));
  const totalAdd = diffs.reduce((a, d) => a + parseDiff(d.diff).filter((r) => r.t === 'add').length, 0);
  const totalDel = diffs.reduce((a, d) => a + parseDiff(d.diff).filter((r) => r.t === 'del').length, 0);
  return `<div class="diff-toolbar">
      <span><b>${diffs.length}</b> files · <span class="add-c">+${totalAdd}</span> <span class="del-c">-${totalDel}</span></span>
      <label><input type="checkbox" id="onlyCommented" ${onlyCommented ? 'checked' : ''}> Only files with comments</label>
      <a href="#" data-act="expand-all" style="margin-left:auto">Expand all</a></div>
    ${general.length ? `<div class="section"><h3>General comments</h3>${general.map(([f, i]) => findingCard(f, { idx: i }).replace('class="thread', `id="f-${i}" class="thread`)).join('')}</div>` : ''}
    ${filesHtml || '<div class="muted">No changes.</div>'}`;
}

function discussionHtml() {
  const threads = humanThreads();
  if (!threads.length) return '<div class="muted">No comments on GitLab yet.</div>';
  return threads.map((d) => {
    const p = d.notes[0].position;
    return `<div class="section">${p ? `<div class="loc muted" style="margin-bottom:4px">${esc(p.new_path)}${p.new_line ? ':' + p.new_line : ''}</div>` : ''}${threadHtml(d)}</div>`;
  }).join('');
}

function gotoFinding(i) {
  activeTab = 'changes';
  renderTab();
  const go = () => {
    const el = document.getElementById(`f-${i}`);
    if (!el) return;
    el.closest('.file')?.classList.remove('collapsed');
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const row = el.closest('tr')?.previousElementSibling;
    if (row) { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); }
  };
  if (changes) setTimeout(go, 30);
  else { const iv = setInterval(() => { if (changes) { clearInterval(iv); setTimeout(go, 30); } }, 150); }
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (e) => {
  // ---- GitLab commenting
  if (e.target.closest('[data-stale-cancel]')) { e.preventDefault(); e.target.closest('.stale-warn').remove(); return; }
  const anyway = e.target.closest('[data-editor-anyway]');
  if (anyway) {
    const ed = anyway.closest('.gl-editor');
    ed.dataset.confirmed = '1';
    anyway.closest('.stale-warn').remove();
    return ed._submit();
  }
  const postBtn = e.target.closest('[data-post]');
  if (postBtn) {
    const idx = +postBtn.dataset.post;
    const f = findings()[idx];
    const forced = postBtn.hasAttribute('data-post-anyway');
    let target = forced && pendingPost[idx] ? pendingPost[idx] : { ...findingTarget(f), lineEnd: f.line_end || f.line, baseSha: reviewRec()?.sha };
    postBtn.disabled = true; postBtn.textContent = forced ? 'Posting…' : 'Checking latest commits…';
    if (!forced) {
      const chk = await checkBeforePost(target, f.code);
      if (chk && chk.newLine) target = { ...target, newLine: chk.newLine, altLine: null };
      if (chk && (chk.status === 'changed' || chk.codeFound === false)) {
        pendingPost[idx] = chk.codeFound === false ? { path: target.path, newLine: null } : target; // gone → post as a general comment
        const actions = postBtn.closest('.note-actions');
        actions.insertAdjacentHTML('afterend', staleWarningHtml(chk, `data-post="${idx}" data-post-anyway`));
        postBtn.disabled = false; postBtn.textContent = 'Comment this on GitLab';
        return;
      }
      if (chk?.status === 'moved') toast('Line moved', chk.message, 6000);
    }
    postBtn.textContent = 'Posting…';
    try {
      const r = await postToGitLab(target, findingToMarkdown(f));
      await markPosted(idx, r);
      delete pendingPost[idx];
      document.querySelectorAll('.stale-warn').forEach((w) => w.querySelector(`[data-post="${idx}"]`) && w.remove());
      if (activeTab === 'changes') renderTab();
      else document.querySelectorAll(`.note-actions[data-idx="${idx}"]`).forEach((el) => (el.outerHTML = findingActions(idx).replace(/<div class="editor-slot"><\/div>$/, '')));
    } catch (err) {
      postBtn.disabled = false; postBtn.textContent = 'Comment this on GitLab';
      toast('Couldn’t post to GitLab', err.message, 12000);
    }
    return;
  }
  const writeBtn = e.target.closest('[data-write]');
  if (writeBtn) {
    const idx = +writeBtn.dataset.write;
    const f = findings()[idx];
    const t = findingTarget(f);
    const slot = writeBtn.closest('.note-actions').nextElementSibling;
    t.baseSha = reviewRec()?.sha; t.lineEnd = f.line_end || f.line;
    return openEditor(slot, t, t.path ? `on ${t.path}${t.newLine ? ':' + t.newLine : ''}` : 'on the merge request', () => activeTab === 'changes' && setTimeout(renderTab, 1200));
  }
  const lineBtnEl = e.target.closest('[data-line-path]');
  if (lineBtnEl) {
    const tr = lineBtnEl.closest('tr');
    let row = tr.nextElementSibling;
    if (!row?.classList.contains('editor-row')) {
      row = document.createElement('tr');
      row.className = 'note-row editor-row';
      row.innerHTML = '<td colspan="3"><div class="editor-slot"></div></td>';
      tr.after(row);
    }
    const { linePath, new: n, old: o } = lineBtnEl.dataset;
    const target = { path: linePath, newLine: n ? +n : null, oldLine: n ? null : o ? +o : null, baseSha: changes?.headSha || detail.live?.sha || detail.mr.sha };
    return openEditor(row.querySelector('.editor-slot'), target, `on ${linePath}:${n || o}`, () => setTimeout(renderTab, 1200));
  }
  const replyBtn = e.target.closest('[data-reply]');
  if (replyBtn) {
    replyBtn.classList.add('hidden');
    return openEditor(replyBtn.nextElementSibling, { discussionId: replyBtn.dataset.reply }, 'Reply', () => setTimeout(renderTab, 1200));
  }
  const etab = e.target.closest('[data-etab]');
  if (etab) {
    const ed = etab.closest('.gl-editor');
    ed.querySelectorAll('[data-etab]').forEach((b) => b.classList.toggle('on', b === etab));
    const preview = etab.dataset.etab === 'preview';
    ed.querySelector('.gl-preview').innerHTML = preview ? md(ed.querySelector('textarea').value) || '<span class="muted">Nothing to preview</span>' : '';
    ed.querySelector('.gl-preview').classList.toggle('hidden', !preview);
    ed.querySelector('textarea').classList.toggle('hidden', preview);
    return;
  }
  if (e.target.closest('[data-esubmit]')) return e.target.closest('.gl-editor')._submit();
  if (e.target.closest('[data-ecancel]')) {
    const ed = e.target.closest('.gl-editor');
    const slot = ed.parentElement;
    ed._cancel();
    slot.closest('.thread-foot')?.querySelector('[data-reply]')?.classList.remove('hidden');
    if (slot.closest('.editor-row')) slot.closest('.editor-row').remove();
    return;
  }
  if (e.target.closest('[data-save-skill]')) {
    const m = $('#msg-skill');
    try {
      setup = await api('/api/settings/skill', { method: 'POST', body: JSON.stringify({ id: $('#skillSel').value }) });
      $('#setupBody').innerHTML = setupHtml();
      const m2 = $('#msg-skill'); m2.className = 'save-msg ok'; m2.textContent = '✓ New AI reviews will use this skill';
    } catch (err) { m.className = 'save-msg bad'; m.textContent = '✕ ' + err.message; }
    return;
  }
  if (e.target.closest('[data-login-close]')) return closeClaudeLogin();
  if (e.target.closest('[data-login-cancel]')) { await api('/api/settings/claude/login', { method: 'POST', body: JSON.stringify({ cancel: true }) }).catch(() => {}); return closeClaudeLogin(); }
  if (e.target.closest('[data-login-code]')) {
    const code = $('#loginCode').value.trim();
    if (!code) return $('#loginCode').focus();
    await api('/api/settings/claude/login', { method: 'POST', body: JSON.stringify({ code }) }).catch((err) => toast('Couldn’t send the code', err.message));
    $('#loginCode').value = '';
    return;
  }
  const sv = e.target.closest('[data-save]');
  if (sv) return saveSetup(sv.dataset.save, sv);
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    setup = await api('/api/settings/remove', { method: 'POST', body: JSON.stringify({ which: rm.dataset.remove }) });
    delete lastHealth[rm.dataset.remove];
    $('#setupBody').innerHTML = setupHtml();
    return refresh();
  }
  const ct = e.target.closest('[data-claude-test]');
  if (ct) {
    const m = $('#msg-claude');
    ct.disabled = true; m.className = 'save-msg'; m.innerHTML = '<span class="spinner"></span> Asking Claude…';
    const r = await fetch('/api/settings/claude/test', { method: 'POST' });
    const j = await r.json();
    setup = { ...setup, ...j };
    $('#setupBody').innerHTML = setupHtml();
    const m2 = $('#msg-claude');
    m2.className = `save-msg ${j.test?.ok ? 'ok' : 'bad'}`;
    m2.textContent = j.test?.ok ? '✓ Claude Code works and is signed in' : '✕ ' + (j.error || 'Failed');
    return;
  }
  const card = e.target.closest('.card');
  if (card) return openTask(card.dataset.key);
  if (e.target.id === 'modal') return closeModal();
  const tab = e.target.closest('[data-tab]');
  if (tab) { activeTab = tab.dataset.tab; return renderTab(); }
  const tl = e.target.closest('[data-tab-link]');
  if (tl) { e.preventDefault(); activeTab = tl.dataset.tabLink; return renderTab(); }
  const g = e.target.closest('[data-goto]');
  if (g) return gotoFinding(+g.dataset.goto);
  const tog = e.target.closest('[data-toggle]');
  if (tog) return tog.parentElement.classList.toggle('collapsed');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  e.preventDefault();
  if (act === 'close') return closeModal();
  if (act === 'export') {
    const blob = new Blob([JSON.stringify(await DB.exportAll(), null, 1)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `auto-pr-reviewer-${new Date().toISOString().slice(0, 10)}.json` });
    return a.click();
  }
  if (act === 'claude-login') return openClaudeLogin();
  if (act === 'show-connect') { showConnect = true; setupOpen = false; return renderConnect(); }
  if (act === 'expand-all') return document.querySelectorAll('.file.collapsed').forEach((f) => f.classList.remove('collapsed'));
  const key = openKey;
  if (act === 'rerun') await api(`/api/mr/${key}/review`, { method: 'POST' });
  if (act === 'cancel') await api(`/api/mr/${key}/cancel`, { method: 'POST' });
  if (act === 'done') {
    const done = !detail.mr.doneManual;
    const t = await DB.get('tasks', key);
    if (t) await DB.put('tasks', { ...t, doneManual: done, leftAt: done ? Date.now() : t.leftAt });
    await api(`/api/mr/${key}/done`, { method: 'POST', body: JSON.stringify({ done }) });
  }
  await loadDetail();
  refresh();
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'skillSel') { const x = setup?.skill?.available.find((s) => s.id === e.target.value); $('#skillDesc').textContent = x?.description || ''; } if (e.target.id === 'onlyCommented') renderTab(); if (e.target.id === 'hideDrafts') renderBoard();
  if (e.target.id === 'fAuthor' || e.target.id === 'fRepo') { filt.author = $('#fAuthor').value; filt.repo = $('#fRepo').value; saveFilt(); renderBoard(); } });
$('#fClear').addEventListener('click', (e) => { e.preventDefault(); filt.author = ''; filt.repo = ''; $('#fAuthor').value = ''; $('#fRepo').value = ''; saveFilt(); renderBoard(); });
document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('.gl-editor textarea')) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.target.closest('.gl-editor')._submit(); }
    return; // Escape inside the editor shouldn't close the popup
  }
  if (e.key === 'Escape' && openKey) closeModal();
});
$('#search').addEventListener('input', renderBoard);
$('#syncBtn').addEventListener('click', async () => {
  $('#syncBtn').disabled = true;
  $('#syncInfo').textContent = 'Syncing…';
  try { await api('/api/sync', { method: 'POST' }); } finally { $('#syncBtn').disabled = false; refresh(); }
});
$('#connBtn').addEventListener('click', () => { showConnect = true; setupOpen = false; renderConnect(); });
$('#healthBtn').addEventListener('click', async () => {
  const b = $('#healthBtn'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> Checking…';
  try {
    for (const k in lastHealth) delete lastHealth[k];
    setup = await api('/api/settings/health', { method: 'POST' });
    $('#setupBody').innerHTML = setupHtml();
    await refresh();
  } finally { b.disabled = false; b.textContent = '⟳ Run health check'; }
});
$('#connDone').addEventListener('click', () => { showConnect = false; renderConnect(); refresh(); });
$('#notifyBtn').addEventListener('click', async () => { await Notification.requestPermission(); renderTop(); });

handleAuthRedirect();
// paint instantly from the browser DB, then fetch fresh state
Promise.all([DB.all('tasks'), DB.all('reviews')]).then(([t, r]) => {
  t = withLocalResults(t, r);
  boardTasks = t;
  if (t.length && !state) { $('#connect').classList.add('hidden'); renderBoard(); }
}).catch(() => {});
DB.pruneCache(7 * 86400_000).catch(() => {});
refresh().then(() => { if (location.hash.length > 1) openTask(location.hash.slice(1)); });
setInterval(refresh, 10_000);
