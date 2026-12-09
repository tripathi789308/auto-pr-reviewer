# Auto PR Reviewer

**One local Kanban board for every GitLab merge request you're asked to review — with the Jira ticket summarised next to it and an automatic Claude Code review waiting by the time you open it.**

![The board: To review → AI reviewing → Ready for you → Done](docs/screenshots/1-board.png)

```bash
npx auto-pr-reviewer
```

Runs on your own laptop. No server to host, no shared AI account: reviews run with **your** Claude Code login, against **your** local clones, using **your** GitLab and Jira tokens — which never leave your machine.

---

## What it does

- **Every review request in one place.** Pulls every open GitLab MR where you're a reviewer and keeps the board in sync every 3 minutes. Desktop notifications when a new one arrives and when its AI review is ready.
- **Ticket vs. MR, in plain English.** A fast summary of what the Jira ticket asks for, what the MR actually does, and whether it looks like it covers the ticket — ready within seconds.
- **An AI review before you start.** Claude Code reviews each MR in the background with a review skill (bundled, or your own), in a fixed order: business logic → leakage → coding standards → security → error tolerance → auditing. New commits trigger a new review.
- **Findings on the exact line.** A GitLab-style diff with the AI's findings — severity, quoted code, the failure scenario and a suggested fix — anchored to `file:line`, next to the existing GitLab threads.
- **One click to GitLab.** *Comment this on GitLab* posts a finding under your name; *Write here on GitLab* opens a Markdown editor on that line. You can also comment on any diff line or reply to any thread.
- **Your data stays local.** Board, reviews and history live in your browser (IndexedDB, with export); tokens live in `~/.auto-pr-reviewer`.

## Screenshots

| | |
|---|---|
| ![MR overview with ticket and MR summaries](docs/screenshots/3-mr-overview.png) **MR overview** — what the ticket wants, what the MR does, and the review verdict | ![AI review report](docs/screenshots/6-ai-review-report.png) **AI review** — findings grouped by review step |
| ![AI comment in the diff with the GitLab editor](docs/screenshots/4-inline-ai-comments.png) **Inline findings** — comment on GitLab straight from the diff | ![A bug finding on its line](docs/screenshots/5-bug-finding-in-diff.png) **Bug on its line** — with the suggested fix |
| ![Review in progress](docs/screenshots/7-review-in-progress.png) **Live progress** — what Claude is doing right now | ![Board filtered by repo](docs/screenshots/2-board-filtered-by-repo.png) **Filters** — by author and repo |

![Setup screen with health checks](docs/screenshots/8-setup-health-checks.png)

*Setup takes a minute: every token is health-checked before it's saved.*

## Requirements

- **Node.js 18+**
- **[Claude Code](https://docs.claude.com/en/docs/claude-code)** installed and logged in (`claude`, then `/login`)
- **Local clones** of the repos you review, under one folder
- A **GitLab personal access token** (`api` scope) and, optionally, a **Jira API token**

## Install & run

**Option A — npx (recommended).** Run it from the folder that holds your repo clones:

```bash
cd ~/projects
npx auto-pr-reviewer
```

**Option B — install it.**

```bash
npm install -g auto-pr-reviewer
auto-pr-reviewer --repos ~/projects
```

**Option C — from source.**

```bash
git clone https://github.com/tripathi789308/auto-pr-reviewer.git
cd auto-pr-reviewer
npm start          # no npm install needed: zero dependencies
```

It opens **http://localhost:4517**. The first screen is **Set up Auto PR Reviewer**:

1. **Workspace** — the folder with your clones (searched 3 levels deep, matched by git remote), your GitLab URL (self-hosted works), and optionally a group and your Jira project keys.
2. **GitLab** — a classic personal access token with the `api` scope. The screen links to GitLab's token page with the name and scope pre-filled.
3. **Jira** (optional) — your site, login email and an API token.
4. **Claude Code** — checks that `claude` is installed and signed in.

Every *Save & check* runs a health check (valid token, scopes, expiry, can it read your review requests, can it read a ticket) and saves nothing if a check fails.

### Start at login (macOS)

```bash
npm install -g auto-pr-reviewer
auto-pr-reviewer autostart --repos ~/projects     # undo: auto-pr-reviewer autostart --remove
```

The board is then always at http://localhost:4517 and notifications keep coming with no terminal open. Logs: `~/.auto-pr-reviewer/logs/server.log`.

### Command line

```
auto-pr-reviewer                   start the board
auto-pr-reviewer --repos <folder>  folder with your repo clones (default: where you run it)
auto-pr-reviewer --port <n>        another port (default 4517)
auto-pr-reviewer --no-open         don't open the browser
auto-pr-reviewer autostart         macOS: start at login
```

## How the AI review works

For each MR, Auto PR Reviewer runs Claude Code in your local clone of that repo:

```
claude -p --output-format stream-json --plugin-dir ./claude-plugin --allowedTools <read-only tools>
```

It hands over the MR link, description, head commit and the Jira ticket, and asks the review skill to finish with a small JSON block that fills the board, the inline comments and the counters. Claude only gets read-only tools (`Read`, `Grep`, `Glob`, sub-agents, `git`, …). It never checks out, commits, pushes or comments on its own — posting to GitLab is always your click.

Reviews run one at a time by default (`REVIEW_CONCURRENCY`). Drafts are skipped unless `REVIEW_DRAFTS=true`. Merged MRs drop off the board automatically.

### Bring your own review skill

The app ships a `code-review` skill in `claude-plugin/skills/`, loaded with `--plugin-dir` so everyone running the same copy reviews the same way. In **⚙ Setup → Code review skill** you can switch to any skill in your own `~/.claude/skills/`. Any review skill works; the app only adds the final JSON instruction.

### What does it cost?

Reviews run on whatever account Claude Code is logged into. On a Claude subscription, reviews count toward your plan's usage; the dollar figure the app shows is Claude Code's API-price estimate, not a charge. If `ANTHROPIC_API_KEY` is set where you start the app, Claude Code bills that API key instead.

## Privacy

- Tokens and settings: `~/.auto-pr-reviewer/settings.json` (readable only by you).
- Board, reviews and history: your browser's IndexedDB (export from the stats bar).
- The app itself only talks to GitLab and Jira. The AI review is done by Claude Code, which sends the code it reads to Anthropic under your Claude account, exactly as when you use Claude Code yourself.

## Configuration

Everything is set on the Setup screen. A `.env` (next to the app, or in `~/.auto-pr-reviewer/.env`) is optional; see [`.env.example`](.env.example) for every option, including `CLAUDE_MODEL`, `SUMMARY_MODEL`, `SYNC_INTERVAL_MIN` and optional GitLab/Atlassian SSO apps instead of tokens.

## Sharing with your team

Send them the link. Each person runs it on their own laptop with their own tokens and Claude login, so there's nothing to host and no shared credentials. To standardise how your team reviews, fork the repo and edit `claude-plugin/skills/code-review/SKILL.md`.

## License

[MIT](LICENSE)
