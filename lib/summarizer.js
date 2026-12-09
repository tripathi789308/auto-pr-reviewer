// Quick, cheap plain-English summary of "what the ticket wants" vs "what the MR does".
// Runs a tool-less `claude -p` (fast model) on the ticket + MR text only — no repo access.
const { spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const EventEmitter = require('events');
const { extractJson } = require('./reviewer');

const PROMPT_VERSION = 'v2-detailed'; // bump to regenerate every summary when the prompt changes

function hashInput(mr, tickets) {
  const h = crypto.createHash('sha1');
  h.update(PROMPT_VERSION);
  h.update(mr.title + '\n' + mr.description);
  for (const t of tickets) h.update('\n' + t.key + (t.summary || '') + (t.descriptionText || ''));
  return h.digest('hex').slice(0, 16);
}

function prompt(mr, tickets) {
  const t = tickets.filter((x) => !x.unavailable);
  return `You help a busy code reviewer. In simple, plain English (short sentences, no jargon, no markdown), explain what the Jira ticket asks for and what the merge request does, so the reviewer understands both without opening them.

## Jira ticket(s)
${t.length ? t.map((x) => `${x.key}: ${x.summary || ''}\n${(x.descriptionText || '(no description)').slice(0, 6000)}`).join('\n\n') : '(not available)'}

## Merge request
Title: ${mr.title}
Branch: ${mr.sourceBranch}
Description:
${(mr.description || '(empty)').slice(0, 6000)}

Reply with ONLY one fenced \`\`\`json block:
{"ticket_wants": "one sentence, max 25 words: the goal of the ticket (null if no ticket text)",
 "ticket_points": ["3-6 points, max 20 words each: the problem today, what must change, important cases or limits, what is out of scope"],
 "mr_does": "one sentence, max 25 words: the main thing the MR changes",
 "mr_points": ["3-6 points, max 20 words each: each notable change in the MR, in plain words (what behaves differently afterwards)"],
 "match": "yes | partly | no | unknown  (does the MR, as described, cover what the ticket asks?)",
 "gap": "max 15 words: the main thing that looks missing when match is partly/no, else empty string",
 "gaps": ["0-4 points, max 18 words each: ticket items the MR description doesn't seem to cover"]}`;
}

class Summarizer extends EventEmitter {
  constructor(cfg, store, { getTickets }) {
    super();
    this.cfg = cfg;
    this.store = store;
    this.getTickets = getTickets;
    this.queue = [];
    this.busy = false;
    store.data.summaries = store.data.summaries || {};
  }

  async enqueue(key, { force = false } = {}) {
    const mr = this.store.data.mrs[key];
    if (!mr || this.queue.includes(key)) return;
    const tickets = await this.getTickets(mr);
    const hash = hashInput(mr, tickets);
    const prev = this.store.data.summaries[key];
    if (!force && prev && prev.hash === hash && prev.status !== 'error') return;
    if (!force && prev && prev.hash === hash && prev.status === 'error' && Date.now() - prev.at < 30 * 60_000) return;
    this.store.data.summaries[key] = { ...(prev || {}), key, hash, status: 'queued', at: Date.now() };
    this.queue.push(key);
    this.pump();
  }

  async pump() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const key = this.queue.shift();
    try {
      await this.run(key);
    } catch (e) {
      Object.assign(this.store.data.summaries[key] || {}, { status: 'error', error: e.message, at: Date.now() });
    }
    this.store.save();
    this.emit('finished', key);
    this.busy = false;
    this.pump();
  }

  async run(key) {
    const mr = this.store.data.mrs[key];
    const s = this.store.data.summaries[key];
    if (!mr || !s) return;
    s.status = 'running';
    const tickets = await this.getTickets(mr);
    const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config'];
    if (this.cfg.model) args.push('--model', this.cfg.model);
    const text = await new Promise((resolve, reject) => {
      const child = spawn(this.cfg.claudeBin, args, { cwd: os.tmpdir(), env: process.env });
      let out = '', err = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), 3 * 60_000);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
      child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Could not start ${this.cfg.claudeBin}: ${e.message}`)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        let j;
        try {
          j = JSON.parse(out);
        } catch {
          return reject(new Error(`claude exited ${code}: ${(err || out).slice(-400)}`));
        }
        if (j.is_error) return reject(new Error(`Claude Code refused: ${String(j.result || err || 'no message').slice(0, 400)}`));
        try {
          resolve(j.result || '');
        } catch {
          reject(new Error(`claude exited ${code}: ${(err || out).slice(-400)}`));
        }
      });
      child.stdin.end(prompt(mr, tickets));
    });
    const found = extractJson(text) || extractJson('```json\n' + text);
    if (!found) throw new Error('Summary was not valid JSON');
    const v = found.value;
    Object.assign(s, {
      status: 'done',
      at: Date.now(),
      ticketWants: v.ticket_wants || null,
      mrDoes: v.mr_does || null,
      match: v.match || 'unknown',
      gap: v.gap || '',
      ticketPoints: Array.isArray(v.ticket_points) ? v.ticket_points.slice(0, 6) : [],
      mrPoints: Array.isArray(v.mr_points) ? v.mr_points.slice(0, 6) : [],
      gaps: Array.isArray(v.gaps) ? v.gaps.slice(0, 4) : [],
      acked: false,
      error: null,
    });
  }
}

module.exports = Summarizer;
