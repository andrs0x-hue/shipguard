# ShipGuard — Go/No-Go Ship Confidence for Jira

Forge app for **CODEGEIST 2026** (Atlassian), category **Apps for Software Teams**.

- **Deadline:** 22 Dec 2026 12:00 PT (23 Dec 03:00 WIB). Judging 5 Jan–3 Feb 2027, winners ~15 Feb 2027.
- **Prizes:** $120,000 pool; 1st $15,000 / 2nd $8,000 / 3rd $5,000 per category. One entry can win 1 grand + 1 bonus.
- **Bonus targets:** Best Agents — Rovo/Assignable agents ($1,500 × 6) **and** Best Teamwork Graph integration ($1,500 × 6). One entry can only win one bonus, so the Devpost form should list both and let the judges pick.
- **Judging:** 20% each — Technological Implementation, Design, Potential Impact, Innovation, Presentation.

## What it does

ShipGuard answers one question for a software team: **is this safe to ship?**

- **Jira issue panel (UI Kit)** — every work item shows a **Ship Score 0–100** with a verdict (GO ≥ 80 / CAUTION 50–79 / NO-GO < 50) and the reasons behind it: no owner, missing test plan, open blockers, stale dependencies, no linked Confluence decision (Epics), assignee overload, stale item, open sub-tasks. Caps apply to the score: an open blocker caps at 79, an unowned high-priority item at 49, untouched (To Do) work at 79.
- **Issue-context badge (`jira:issueContext`)** — the same score as a live lozenge next to the "ShipGuard" label on the right side of the issue view (e.g. "79 CAUTION"), so the verdict is visible without opening "View app actions". Expanding the panel shows the full panel detail.
- **Rovo agent "ShipGuard"** — chat in natural language:
  - *"which issues are riskiest to ship?"* → `riskiest-issues` (scores open items, riskiest first; a project or JQL is required)
  - *"what's blocking SHIP-12?"* → `blocking-issues` (blockers + their scores)
  - *"what's blocking this release?" / "is v2.4 ready?"* → `release-version` (weakest-link verdict for a fix version)
  - *"who is overloaded?"* → `team-overload` (open-item counts per team member from the Teamwork Graph; returns no verdict)
  - *"who should own this issue?"* → `suggest-owner` (suggests the lowest-load member of the reporter's team for an unowned item — a suggestion only, it never assigns anyone)
- **No paid LLM, no Forge LLM** — the agent is Rovo itself; the app only supplies data via GET actions. Scoring is deterministic rules, not a model call.

## Project layout

```
shipguard/
├── manifest.yml            # issuePanel + issueContext + rovo:agent + 5 actions + 9 scopes
├── package.json            # @forge/api, @forge/react, @forge/resolver, @forge/bridge
├── prompts/prompt.md       # Rovo agent prompt (what each action answers)
├── src/
│   ├── index.js            # entry: panel resolver + 5 Rovo action handlers + issueContextStatus
│   ├── scoring.js          # PURE scoring engine — no Forge imports, unit-tested
│   ├── enrich.js           # ONE enrichment path (test plan, stale deps, Confluence, load)
│   ├── twg.js              # Teamwork Graph client (curated GraphQL, 25/page, retries)
│   ├── site.js             # site baseUrl via serverInfo (no extra scope); webUrl builder
│   ├── actions.js          # riskiestIssues / blockingIssues / releaseVersion / teamOverload / suggestOwner
│   ├── issueContext.js     # dynamicProperties handler: live Ship Score lozenge
│   ├── resolvers/index.js  # getShipScore (panel backend)
│   └── frontend/index.jsx  # UI Kit issue panel
└── test/                   # 65 tests, plain node:test — no Atlassian needed
```

## Scoring rules (src/scoring.js)

Start at 100, deduct per signal. Every signal is tri-state — fired, clear,
or unknown (data missing) — and the score reports confidence as
"N of M applicable signals evaluated" (M excludes signals that do not apply
to this issue, e.g. Confluence on a non-Epic). Caps apply to the score after deductions:

| Signal | Points |
|---|---|
| No owner | −25 |
| High priority + no owner (extra) | −10 |
| No test plan | −15 |
| Blocked by open item | −20 each, capped −30 |
| Stale dependency (blocker unmoved 14+ days) | −10 |
| No linked Confluence decision (Epic only) | −8 |
| Assignee 11–20 open items | −10 |
| Assignee 21+ open items | −15 |
| No update in 14+ days | −10 |
| No update in 30+ days | −15 |
| Sub-tasks open | −5 |
| Sub-tasks exist, none done (3+) | −10 |

| Cap (applies to the score, with a reason line when it bites) | Limit |
|---|---|
| Open blocker | 79 |
| Unowned high-priority item | 49 |
| Work not started (To Do) | 79 |

Done items score 100/GO. Score clamps 0–100. Unknown data is **not**
penalised — a signal that cannot be judged is reported as unevaluated
(e.g. no test-plan text and no description to check), never silently treated
as safe.

## Environment (verified 7 Dec 2026)

- Node **v24.22.1**, npm **10.9.4**, Forge CLI **16.1.0** (`npm install -g @forge/cli@latest`)
- `npm install` OK (522 packages), `npm test` → **27/27 pass**
- `forge lint` → see "Blocked" below (needs login for full validation)

## Setup — what still needs Andreas (Atlassian login)

> **Nothing below has been done. No Atlassian account was created, nothing was deployed, installed, or submitted, and no money was spent.**

1. **Create an Atlassian account + dev site** (Andreas, in his own browser):
   - Sign up at atlassian.com, then create a **Jira Cloud site on a Standard or Premium trial** — Rovo is paid-only, a free site has no Rovo. The trial includes Rovo.
   - Andreas must be **organization admin** on that site (installing Teamwork Graph scopes needs org admin approval).
2. **Login the CLI** (in a terminal on his machine, or this VM once he provides them — never paste secrets in chat):
   ```bash
   forge login
   # or: FORGE_EMAIL=... FORGE_API_TOKEN=... forge whoami
   ```
   Get the API token from id.atlassian.com/manage-profile/security/api-tokens.
3. **Register the app and get its id:**
   ```bash
   cd ~/workspace/codegeist/shipguard
   forge create shipguard --template jira-issue-panel-ui-kit --non-interactive
   # forge create writes app.id into manifest.yml — copy that id into THIS
   # manifest.yml (this scaffold's manifest deliberately has no app.id yet),
   # or merge these modules into the generated app directory instead.
   # Alternative for this scaffold: `forge register` (also needs login) —
   # it registers this manifest as-is and writes the id in place.
   # (`forge lint` currently fails with "Register your app by running
   # forge register" until that step is done.)
   ```
   Note: `forge create` non-interactive also needs a developer-space id (`forge developer-spaces list`) and `forge settings set usage-analytics false` — both are set/known only after login.
4. **Deploy + install (dev environment first):**
   ```bash
   forge deploy --non-interactive -e development
   forge install --non-interactive --site <your-site>.atlassian.net --product jira -e development
   # Approve the 9 scopes incl. the Teamwork Graph ones as org admin.
   forge logs --since 15m   # check the action logs
   ```
   Per the template AGENTS.md: always `pwd` first, run Forge commands from the app root, and redeploy + reinstall whenever scopes change.
5. **Distribution link for the judges** (after it works on the dev site):
   ```bash
   forge deploy -e production
   ```
   Then in the developer console → Distribution → Sharing (NOT "Sharing within organization" — judges outside the org couldn't install that). Pick Jira as the product, copy the installation link. That link goes in the Devpost form.
6. **Devpost submission:** category *Apps for Software Teams*, bonuses *Best Agents* + *Best Teamwork Graph integration*, install link + public YouTube demo video < 5 min (show the app working in the first minute).

## Demo data plan (for the dev site, before recording)

Create a test project (e.g. `SHIP`) with ~8 issues that show every verdict:
- 2× GO: owner + test plan + fresh, In Progress, no blockers. (Note: a To Do
  issue can never score above 79 — the To Do cap — so GO demos must be
  In Progress.)
- 3× CAUTION: one missing test plan, one overloaded assignee (give them 12 open items), one stale 20 days.
- 2× NO-GO: no owner + high priority (caps at 49); no test plan + open blocker + stale 30+ days.
- 1× Done (shows 100/GO).
- 1× Epic linked to a Confluence decision page; 1× Epic without one (−8).
- A team of 3–4 people with assigned items, so the Rovo "who is overloaded?" answer is real.
- Record: panel on a NO-GO issue → Rovo chat "which issues are riskiest to ship?" → "what's blocking SHIP-x?" → "what's blocking this release?" (fix version) → "who is overloaded?".

## Open risks

- **Rovo needs a paid plan.** Free Jira site = no Rovo agent to demo. Standard/Premium trial is the path; confirm the trial still includes Rovo at signup time.
- **Org admin install.** Teamwork Graph scopes (`read:graph:*`) need an org admin to approve the install. If Andreas isn't org admin on the test site, install is blocked.
- **Teamwork Graph is Preview (since 15 Oct 2026).** Curated GraphQL only — raw Cypher is refused, max 25 rows/page, operation names must be `[company]_[operation]` (company ≥ 3 chars, operation ≥ 4). The client (`src/twg.js`) handles paging, retries with backoff, and flags incomplete reads via `notes` instead of inventing empty answers. Verified pattern from the dev.to tutorial; not yet run against a live site.
- **Scope names to re-verify at first `forge lint`:** `search:jira` (JQL search) and the six `read:graph:*` scopes. Lint will flag anything invalid.
- **Panel issue-key resolution** (`req.context.extension.issue.key` / `useProductContext`) is the standard pattern but untested here — verify on first deploy; the resolver also accepts an explicit `issueKey` payload as fallback.
- **Judge install link ≠ dev install.** Judges install from the Sharing link; test that link on a second clean site before submitting.
- **Competition is large** (thousands of Devpost registrants). The differentiator is the panel + agent + graph working together on real demo data, not the idea alone.

## Sources

- Codegeist 2026 tutorial (Teamwork Graph + Rovo agent in Forge, 234 lines JS, 8 scopes, 3 GET actions): https://dev.to/mihai_leanzero/atlassian-teamwork-graph-api-forge-rovo-agent-3mcc
- Atlassian: Build a Rovo Agent hello world app: https://developer.atlassian.com/platform/forge/build-a-hello-world-rovo-agent/
- Templates used verbatim as base (public Forge template CDN, no login): `jira-issue-panel-ui-kit` + `rovo-agent-rovo` from `forge-templates-bifrost.prod-east.frontend.public.atl-paas.net`
