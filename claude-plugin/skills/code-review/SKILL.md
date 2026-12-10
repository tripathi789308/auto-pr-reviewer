---
name: code-review
description: "Review a merge request, branch, or the changes since a fixed point (commit, branch, tag, or merge-base) in a fixed order: understand the ticket, check the business logic fixes it, check it doesn't leak into other behaviour, then coding standards, security, error tolerance and auditing. Reports every finding with exact file:line and the quoted code. Use when the user wants to review an MR/PR link, a branch, work-in-progress changes, or asks to \"review since X\"."
---

Review the diff between the change's head and a fixed point, in this order. Each step builds on the previous one, so don't skip ahead: you can't judge whether logic is right before you know what the ticket asked for.

1. **Ticket description**: what the MR/commits say they do.
2. **Jira ticket**: what actually needs to be implemented.
3. **Business logic**: does the change fix that problem?
4. **No leakage**: does it break or change anything else?
5. **Coding standards**
6. **Security standards**
7. **Error tolerance**
8. **Auditing**

The review is read-only: never check out, commit, push, or post comments to GitLab or Jira unless the user asks.

## Process

### 1. Pin the change

Work out what is under review and capture the diff once.

- **MR link** (`gitlab.com/<group>/<repo>/-/merge_requests/<n>`): in the local clone of that repo, `git fetch origin refs/merge-requests/<n>/head:refs/remotes/mr/<n>` and `git fetch origin <target-branch>` (the MR's target branch, e.g. `main` or `develop`). The head is `mr/<n>`; the fixed point is `git merge-base origin/<target-branch> mr/<n>`. Read files with `git show mr/<n>:<path>`; don't check out.
- **Branch / fixed point**: whatever the user named (SHA, branch, tag, `HEAD~5`). If they named nothing, ask.

Diff: `git diff <fixed-point>...<head>`. Commits: `git log <fixed-point>..<head> --oneline`. Confirm both refs resolve and the diff is non-empty before going on. List commits that belong to a different ticket than the rest (stacked from another branch): skim them only, and flag them in the report.

### 2. Read the ticket description

Read the MR description if there is one, and the commit messages. Note what the change claims to do, and the ticket key(s) it names (`STRM-123`).

### 3. Understand the Jira ticket

Fetch every ticket key from step 2 via the issue tracker (Jira `getJiraIssue`; also read its comments, and the parent ticket if it's a sub-task). If no key is found, ask the user for it; if there truly is no ticket, say so and judge step 4 against the MR description only.

Before reviewing any code, write down in 3-6 bullets:

- the problem, as the user or business sees it;
- what must change (acceptance criteria, cases, edge cases named in the ticket);
- what is explicitly out of scope.

This summary is the yardstick for step 4. Pass it to every sub-agent verbatim.

### 4. Find the standards sources

Search the repo for every file that documents how code should be written (`CLAUDE.md`, `AGENTS.md`, `CODING_STANDARDS.md`, `CONTRIBUTING.md`, `docs/`, `GLOSSARY.md`, `docs/adr/`). If the change spans repos (e.g. playback-api + web-player), do this per repo.

### 5. Spawn the review sub-agents in parallel

Spawn three sub-agents in one message, each with a fresh context. Give each: the repo path, the diff and commit commands, how to read files at the head (`git show <head>:<path>`), the ticket summary from step 3, and the brief below. Every brief ends with the **finding format** (below).

**A. Business logic + leakage** (review steps 3 and 4)

> (a) Does the change fix the problem in the ticket summary? Walk each acceptance criterion and edge case and say whether the code handles it, quoting the code that does. Report criteria that are missing, partial, or implemented wrongly, and behaviour nobody asked for (scope creep).
> (b) Does the logic leak? For every changed or removed function, type, schema field, query, metric, or shared helper, find all its callers and consumers at the head (`git grep <name> <head>`) and check they still behave correctly. Look for: changed return values or nullability, removed code still referenced, changed defaults, flows other than the ticket's that now take a different path, data written differently, metrics/dashboards/alerts that change meaning, and deploy-order dependencies on other repos or MRs.

**B. Coding standards** (review step 5)

> Report every place the diff breaks a documented standard (cite the file and rule), and any **smell baseline** item you spot (paste the baseline below into the prompt). Documented standards can be hard violations; baseline smells are always judgement calls, and a documented repo standard overrides the baseline. Also report missing tests for new branches and edge cases. Skip anything tooling (lint, prettier, tsc) enforces.

**C. Security, error tolerance, auditing** (review steps 6-8)

> **Security**: authentication and authorization on new endpoints/mutations/resolvers (who can call it, is data scoped to the caller's account and profile?), input validation, injection, secrets, PII (viewer emails, names, payment details, tokens) in logs, metrics, errors or responses, abuse (unauthenticated or unrated endpoints, spamming, enumeration), new dependencies.
> **Error tolerance**: what happens when each new external call (API, DB, queue, GraphQL query) fails, times out, or returns empty/null/partial data? Look for unhandled promise rejections, errors thrown into error boundaries or crashing a flow, missing retries or fallbacks where the surrounding code has them, race conditions (double clicks, stale async results, concurrent writes), and loading states.
> **Auditing**: can someone reconstruct what happened later? New writes, state changes and user-triggered actions should be logged with who (userId/accountId), what and when, at the right level, without PII. Check metrics/alerts still count what they claim, and that failures are logged rather than swallowed silently.

**Finding format** (paste into every brief):

> Verify every finding against the actual code at the head; drop anything you can't confirm. For each finding give: severity (**Bug** / **Risk** / **Nit**); the exact `path/to/file.ts:line` or `:start-end` at the head (get numbers with `git show <head>:<path> | nl -ba`); the problematic code quoted verbatim; why it's a problem, as a concrete failure scenario (input/state → wrong result); and a suggested fix. Also list briefly what you checked and found fine. Under 600 words.

#### Smell baseline

Fowler code smells (_Refactoring_, ch.3). They apply even when a repo documents nothing; the repo overrides them, and each is a judgement call ("possible Feature Envy"), never a hard violation. Each reads *what it is* → *how to fix*:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

### 6. Verify

Sub-agent findings come back in a confident tone whether right or wrong. Before reporting, re-read the quoted lines yourself for every Bug and Risk (`git show <head>:<path> | nl -ba | sed -n <range>p`) and fix or drop any whose file, line or claim doesn't hold.

### 7. Report

Report per MR/repo, in the review order, one heading each:

1. `## Ticket`: the step-3 summary (problem, what must change, out of scope).
2. `## Business logic`: does it fix the problem? Verdict first, then findings.
3. `## Leakage`
4. `## Coding standards`
5. `## Security`
6. `## Error tolerance`
7. `## Auditing`

Each finding: severity, `file:line`, quoted code, failure scenario, fix. Write "No findings" under a heading rather than dropping it, so the reader sees it was checked. Keep each step's findings under its own heading; don't merge or rerank across steps, because a change can fix the ticket and still be insecure, or be clean code that fixes the wrong thing.

When reviewing several MRs for one ticket, end with a **Cross-MR** section: schema/type agreement between them, and deploy-order dependencies.

End with a one-line summary: findings per step and the worst issue within each step.
