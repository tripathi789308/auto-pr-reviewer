const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const PLUGIN_DIR = path.join(__dirname, '..', 'claude-plugin');
const PLUGIN_NAME = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8')).name;
  } catch {
    return null;
  }
})();

const JSON_SHAPE = `{
  "mr_summary": "2-4 plain sentences: what this MR changes and why",
  "ticket_summary": {
    "problem": "the problem as the user/business sees it",
    "must_change": ["acceptance criteria / cases that must be handled"],
    "out_of_scope": ["things explicitly not part of this ticket"]
  },
  "verdict": "approve | approve_with_nits | changes_requested",
  "verdict_reason": "one sentence",
  "steps": [
    { "step": "Business logic | Leakage | Coding standards | Security | Error tolerance | Auditing",
      "summary": "verdict for this step in one sentence, or 'No findings'" }
  ],
  "findings": [
    { "step": "one of the step names above",
      "severity": "Bug | Risk | Nit",
      "file": "repo-relative path at the MR head",
      "line": 123,
      "line_end": 130,
      "title": "short headline",
      "code": "the problematic code, quoted verbatim",
      "body": "markdown: the concrete failure scenario and why it's a problem",
      "suggestion": "markdown: the suggested fix (code allowed)" }
  ],
  "fine": ["short notes on what was checked and found fine"],
  "summary_line": "one line: findings per step and the worst issue"
}`;

function buildPrompt({ mr, repoDir, tickets, skillName, skillFile, skillSource = 'bundled' }) {
  const ticketText = tickets.length
    ? tickets
        .map(
          (t) =>
            `### ${t.key}${t.summary ? ` — ${t.summary}` : ''}\n` +
            (t.unavailable
              ? `(Not fetched: ${t.unavailable}. Fetch it with your Jira tools if you have them.)`
              : `Type: ${t.type || '?'} · Status: ${t.status || '?'}${t.parent ? ` · Parent: ${t.parent.key} ${t.parent.summary || ''}` : ''}\n\n${
                  t.descriptionText || '(no description)'
                }`)
        )
        .join('\n\n')
    : '(No Jira key found in the MR title, branch or description. Judge against the MR description only and say so.)';

  const skillRef = skillSource === 'bundled' && PLUGIN_NAME ? `\`${PLUGIN_NAME}:${skillName}\` skill (or \`${skillName}\`)` : `\`${skillName}\` skill`;

  return `Use the ${skillRef} to review this GitLab merge request: ${mr.webUrl}
If that skill is not available, read ${skillFile} and follow its process exactly.

Context, so you don't need to look it up:
- Project: ${mr.projectPath}, MR !${mr.iid}, source branch \`${mr.sourceBranch}\` → target \`${mr.targetBranch}\`, head SHA ${mr.sha}.
- The local clone of this repo is the current working directory: ${repoDir}
- The review is strictly read-only: never check out, commit, push, or post comments to GitLab or Jira.

## MR title
${mr.title}

## MR description
${mr.description || '(empty)'}

## Jira ticket(s)
${ticketText}

## Output
Write the full review report as the skill specifies. Then end your final message with ONE fenced \`\`\`json block (nothing after it) with exactly this shape:
${JSON_SHAPE}
Rules: include every Bug, Risk and Nit from the report in "findings"; "line"/"line_end" are line numbers in the file at the MR head (new side), verified with \`git show <head>:<path> | nl -ba\`; "file" is the repo-relative path at the head; use null for "line" when a finding isn't tied to a line.`;
}

// Reads the JSON object that follows the last ```json fence. Scans braces (string-aware)
// instead of looking for the closing fence, because findings often contain ``` code blocks.
function jsonAt(text, start) {
  const open = text.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0, inStr = false, escp = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (escp) escp = false;
      else if (c === '\\') escp = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return { value: JSON.parse(text.slice(open, i + 1)), end: i + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractJson(text) {
  text = String(text);
  for (let at = text.lastIndexOf('```json'); at >= 0; at = text.lastIndexOf('```json', at - 1)) {
    const r = jsonAt(text, at + 7);
    if (r) return { value: r.value, start: at, end: r.end };
    if (at === 0) break;
  }
  return null;
}

function describeTool(name, input = {}) {
  const v = input.description || input.command || input.file_path || input.pattern || input.skill || input.prompt || '';
  return `${name}${v ? ': ' + String(v).split('\n')[0].slice(0, 140) : ''}`;
}

class Reviewer extends EventEmitter {
  constructor(cfg, store, { getRepoDir, getTickets }) {
    super();
    this.cfg = cfg;
    this.store = store;
    this.getRepoDir = getRepoDir;
    this.getTickets = getTickets;
    this.queue = [];
    this.running = new Map();
  }

  enqueue(key, { force = false } = {}) {
    const mr = this.store.data.mrs[key];
    if (!mr) return;
    if (this.running.has(key) || this.queue.includes(key)) return;
    const prev = this.store.data.reviews[key];
    if (!force && prev && prev.sha === mr.sha && ['done', 'error'].includes(prev.status)) return;
    this.store.data.reviews[key] = {
      ...(prev && prev.status === 'done' ? { previous: { sha: prev.sha, result: prev.result, finishedAt: prev.finishedAt } } : {}),
      sha: mr.sha,
      status: 'queued',
      queuedAt: Date.now(),
      progress: [],
    };
    this.queue.push(key);
    this.store.save();
    this.pump();
  }

  cancel(key) {
    const p = this.running.get(key);
    if (p) p.kill('SIGTERM');
    this.queue = this.queue.filter((k) => k !== key);
  }

  pump() {
    while (this.running.size < this.cfg.concurrency && this.queue.length) {
      const key = this.queue.shift();
      this.run(key).catch((e) => this.fail(key, e.message));
    }
  }

  fail(key, msg) {
    const r = this.store.data.reviews[key];
    if (r) Object.assign(r, { status: 'error', error: msg, finishedAt: Date.now() });
    this.running.delete(key);
    this.store.save();
    this.emit('finished', key);
    this.pump();
  }

  async run(key) {
    const mr = this.store.data.mrs[key];
    const review = this.store.data.reviews[key];
    const repoDir = this.getRepoDir(mr);
    if (!repoDir) return this.fail(key, `No local clone of ${mr.projectPath} found under REPOS_ROOT. Clone it there and press "Re-run review".`);

    const tickets = await this.getTickets(mr);
    const prompt = buildPrompt({ mr, repoDir, tickets, skillName: this.cfg.skillName, skillFile: this.cfg.skillFile, skillSource: this.cfg.skillSource });

    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--allowedTools', this.cfg.allowedTools];
    if (fs.existsSync(PLUGIN_DIR)) args.push('--plugin-dir', PLUGIN_DIR, '--add-dir', PLUGIN_DIR);
    if (this.cfg.skillSource !== 'bundled' && this.cfg.skillFile) args.push('--add-dir', path.dirname(this.cfg.skillFile));
    if (this.cfg.model) args.push('--model', this.cfg.model);

    Object.assign(review, { status: 'running', startedAt: Date.now(), repoDir, progress: [], skill: `${this.cfg.skillSource === 'bundled' ? 'bundled' : 'personal'}:${this.cfg.skillName}` });
    this.store.save();

    const child = spawn(this.cfg.claudeBin, args, { cwd: repoDir, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.running.set(key, child);
    child.stdin.end(prompt);

    const timer = setTimeout(() => child.kill('SIGTERM'), this.cfg.timeoutMin * 60_000);
    let buf = '';
    let stderr = '';
    let finalText = '';
    let lastAssistantText = '';
    let meta = {};

    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'assistant' && ev.message?.content) {
          for (const c of ev.message.content) {
            if (c.type === 'tool_use') {
              review.progress.push({ at: Date.now(), text: describeTool(c.name, c.input) });
              if (review.progress.length > 40) review.progress.shift();
            } else if (c.type === 'text' && c.text) lastAssistantText = c.text;
          }
          this.store.save();
        } else if (ev.type === 'result') {
          finalText = ev.result || '';
          meta = { costUsd: ev.total_cost_usd, durationMs: ev.duration_ms, turns: ev.num_turns, isError: ev.is_error };
        }
      }
    });
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));

    child.on('error', (e) => {
      clearTimeout(timer);
      this.fail(key, `Could not start "${this.cfg.claudeBin}": ${e.message}`);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (!this.running.has(key)) return; // already failed via 'error'
      this.running.delete(key);
      const text = finalText || lastAssistantText;
      if (meta.isError) {
        // Claude Code answered with an error instead of a review (usage/credit limit, not logged in, …)
        Object.assign(review, { status: 'error', error: `Claude Code refused to run the review: ${(finalText || stderr || 'no message').trim().slice(0, 800)}`, finishedAt: Date.now(), ...meta });
      } else if (!text) {
        Object.assign(review, { status: 'error', error: `claude exited with code ${code}. ${stderr.slice(-800)}`, finishedAt: Date.now() });
      } else {
        const found = extractJson(text);
        const result = found?.value || null;
        const report = (found ? text.slice(0, found.start) : text).trim();
        const f = result?.findings || [];
        const sev = (x) => { const v = String(x || '').replace(/[^a-z]/gi, '').toLowerCase(); return v.startsWith('bug') ? 'Bug' : v.startsWith('risk') ? 'Risk' : v.startsWith('nit') ? 'Nit' : null; };
        const count = (s) => f.filter((x) => sev(x.severity) === s).length;
        Object.assign(review, {
          status: 'done',
          finishedAt: Date.now(),
          acked: false, // the browser stores the result in IndexedDB, then acks so we can drop it
          verdict: result?.verdict || null,
          counts: { Bug: count('Bug'), Risk: count('Risk'), Nit: count('Nit') },
          result,
          report,
          parseError: result ? null : 'Could not read the structured JSON from the review; showing the raw report.',
          ...meta,
        });
        delete review.previous;
      }
      this.store.save();
      this.emit('finished', key);
      this.pump();
    });
  }
}

module.exports = { Reviewer, buildPrompt, extractJson };
