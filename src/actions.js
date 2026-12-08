// ShipGuard: five Rovo actions (all GET, so Rovo automation rules can call
// them too). Each action answers one question the agent prompt routes to it:
//
//   - riskiestIssues:  "which issues are riskiest to ship?"
//   - blockingIssues:  "what's blocking release X / issue Y?"
//   - releaseVersion:  "what's blocking this release?" (a fix version)
//   - teamOverload:    "who is overloaded?"
//   - suggestOwner:    "who should own this unowned issue?" (a suggestion
//                        only — it never assigns anyone)
//
// All reads run as the user asking (api.asUser()), so results are
// permission-filtered to what that person can already see. Actions never
// throw: they return { error } or { ..., notes[] } where notes flags any
// source that could not be read, so the agent says "may be incomplete"
// instead of inventing an empty answer.
//
// Every action returns a top-level `headline` string: the one sentence the
// agent must begin its answer with, copied exactly. The headline always
// states the visibility caveat — scores and counts cover only work items
// the asker can see — and weakest-link verdicts are "weakest visible link".
// Every work-item row carries a `link` field with the ready-made markdown
// link "[KEY](webUrl)" (plain key when no webUrl), so the agent never has
// to assemble a link itself — and a pre-rendered `line` field with the
// whole row as one string ("[KEY](url) — 100/100 GO — summary"), which the
// agent copies exactly. Scores can no longer detach from their links:
// the row text is built here, not re-typed by the model from separate
// fields. `incomplete` is true when the row's assignee read failed after
// retries (see enrich.js) — a GO on such a row is unverified.
//
// Scoring goes through one path only: scoreRaw() in enrich.js
// (normalize + resolveWebUrl + enrichStaleDeps + enrichAndScore). The
// /search/jql calls request full fields, so issues are never re-fetched
// one by one (no N+1), and assignee load is memoized once per distinct
// assignee in a shared cache Map. scoreBatch enriches with a pool of 5
// workers against a 45-second deadline (actions get 55 seconds of
// runtime); when the deadline hits it returns the partial results with
// a note, never nothing. Every action response carries `build`
// (BUILD_ID, bumped on every deploy) and the two scan actions log a
// `score-rows` line after scoring, so a live rerun proves which build
// answered and what it scored.

import api, { route } from "@forge/api";
import { twgAll, Q, userAri, assignedWorkOpen } from "./twg.js";
import { normalizeJiraIssue, isDoneStatus, isClosedNotShipped, hasActiveOwner } from "./scoring.js";
import { enrichStaleDeps, scoreRaw, pushNote } from "./enrich.js";
import { BUILD_ID } from "./build.js";

const log = (event, data) => console.log(JSON.stringify({ shipguard: event, ...data }));

// Decisive diagnostic (round 5): after every scan, log each scored row
// with its build id, so a live rerun proves which build answered and
// what it scored. A later debugging round reads this line from forge
// logs to classify environment vs LLM vs code: if the row for MOBL-56
// says s:100 in the answering build, the 57 came from somewhere else
// (stale build or LLM transcription), not from the current code.
const logScoreRows = (rows) => log("score-rows", { build: BUILD_ID, rows: rows.map((r) => ({ k: r.key, s: r.score, raw: r.rawScore, c: r.confidence, why: r.reasons.slice(0, 4) })) });

// Actions get 55 seconds of runtime (see the Forge invocation limits); the
// scoring pool stops starting new work at 45 seconds so there is margin to
// return the partial answer.
const TIME_BUDGET_MS = 45_000;
const SCORE_POOL = 5;

// Teamwork Graph reads in the team actions (teamFor, teamMembers, member
// workloads) stop retrying after this long from the action start (round 7:
// the live 19.6s suggest-owner call was five sequential candidate reads
// at 2-4s of retries each). The deadline is passed into twg(), which
// skips retries past it — the first attempt always runs, so a fast
// answer is never sacrificed, only the retries are cut.
const TWG_DEADLINE_MS = 15_000;

// After this many CONSECUTIVE member-workload failures, the member loops
// in teamOverload and suggestOwner stop reading the rest and return
// degraded (round 7 circuit breaker): during a TWG outage every further
// read fails the same way, so retrying each member in turn only burns
// the budget and invites the agent to re-invoke. Non-consecutive
// failures do not trip it — the counter resets on every success.
const BREAKER_FAILURES = 2;

// The open-item limit behind both the overload bands and the
// suggest-owner cutoff: above 10 open items a person is overloaded, so
// they are never suggested as an owner.
const OVERLOAD_LIMIT = 10;

// Rovo puts the person chatting in payload.context.accountId.
const askerOf = (payload) => payload?.context?.accountId || null;

// Full fields for a scored issue — one /search/jql page carries everything
// normalize + enrich need, so no per-issue GET follows. `resolution` is
// there for the release done count (Won't Do / Duplicate closed without
// shipping).
const FULL_FIELDS = "summary,assignee,reporter,status,issuetype,priority,labels,description,created,updated,duedate,fixVersions,subtasks,issuelinks,resolution";

// Jira project keys look like SHIP, KAN, ABC123 — uppercase letters, digits
// and underscores, starting with a letter.
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

function validProjectKey(raw) {
  const key = String(raw || "").trim().toUpperCase();
  if (!key) return { key: null, error: null };
  if (!PROJECT_KEY_RE.test(key)) return { key: null, error: `"${raw}" does not look like a Jira project key (letters, digits and underscores, starting with a letter, for example SHIP).` };
  return { key, error: null };
}

// Ready-made markdown link for a work-item row: "[KEY](webUrl)", with [ and
// ] in the key escaped; the plain key when there is no webUrl.
const mdLink = (key, webUrl) => {
  const safe = String(key || "").replace(/([[\]])/g, "\\$1");
  return webUrl ? `[${safe}](${webUrl})` : safe;
};

// Resolve a name or email to one Jira user, as the person asking (they only
// find who they can see).
async function findPerson(text) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user/search?query=${text}&maxResults=5`);
  if (!res.ok) return { error: `user search failed (${res.status})` };
  const users = (await res.json()).filter((u) => u.accountType === "atlassian" && u.active);
  if (users.length === 0) return { error: `no active person matches "${text}"` };
  if (users.length > 1) {
    return { error: `"${text}" matches ${users.length} people: ${users.map((u) => u.displayName).join(", ")}. Ask which one.` };
  }
  return { accountId: users[0].accountId, name: users[0].displayName };
}

async function personName(accountId) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
  return res.ok ? (await res.json()).displayName : accountId;
}

// Open items assigned to one person, via the Teamwork Graph (curated query,
// permission-filtered). "Open" is the status category, not the name.
// Paging stops early once the count passes 20 (the overload band is already
// decided), so `count` may be a lower bound — `lowerBound` says so, and
// `open` is a sample of at most 5 open items for display. Returns
// { count, open, lowerBound, error }.
async function assignedTo(accountId, notes, maxPages = 4, opts = {}) {
  const r = await assignedWorkOpen(accountId, { maxPages, stopAbove: 20, deadline: opts.deadline });
  // User-facing note, never the raw error string (same rule as the
  // assignee-workload note in enrich.js).
  if (r.error) pushNote(notes, 'assigned work could not be read (service temporarily unavailable)');
  else if (r.lowerBound) pushNote(notes, `open-item count is a lower bound (at least ${r.count}); there may be more`);
  return { count: r.count, open: r.sample, lowerBound: r.lowerBound, error: r.error };
}

// Fetch up to `limit` issues for a JQL string, full fields, paging with
// nextPageToken. Returns { issues, truncated, error }. The /search/jql
// response carries no total, so callers must say "at least N", never
// "of M". The response keys of the first page are logged once, so a later
// debugging round can see exactly what the API returned.
async function searchFull(jql, limit, notes) {
  const issues = [];
  let nextPageToken = null;
  let firstPage = true;
  do {
    const page = Math.min(limit - issues.length, 25);
    const url = nextPageToken
      ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=${page}&fields=${FULL_FIELDS}&nextPageToken=${nextPageToken}`
      : route`/rest/api/3/search/jql?jql=${jql}&maxResults=${page}&fields=${FULL_FIELDS}`;
    const res = await api.asUser().requestJira(url);
    if (!res.ok) return { issues, truncated: false, error: `Jira search failed (${res.status}). Check the JQL and that the app has read:jql:jira scope.` };
    const json = await res.json();
    if (firstPage) {
      firstPage = false;
      log("search-jql-keys", { keys: Object.keys(json) });
    }
    issues.push(...(json.issues || []));
    nextPageToken = json.nextPageToken || null;
  } while (issues.length < limit && nextPageToken);
  // truncated is true exactly when another page exists that we did not read.
  return { issues, truncated: Boolean(nextPageToken), error: null };
}

// Score a batch of raw Jira issues: one batched stale-dependency read
// for the whole batch, then a pool of SCORE_POOL workers around scoreRaw()
// — the one per-issue sequence (normalize, webUrl, enrich, score), so the
// scan path and the single-issue path can never diverge again. The
// /search/jql calls request full fields, so issues are never re-fetched
// one by one (no N+1), and assignee load is memoized once per distinct
// assignee in a shared cache Map. Stops starting new work at `deadline`
// and returns what it has, with a note — partial results beat a timeout.
// Returns { rows, partial } with rows sorted riskiest first (score, then
// rawScore as tie-break).
export async function scoreBatch(rawIssues, notes, { deadline = 0 } = {}) {
  const normalized = rawIssues.map((r) => normalizeJiraIssue(r));
  await enrichStaleDeps(normalized, notes);
  const cache = new Map();
  const scored = new Array(normalized.length);
  let partial = false;
  let next = 0;
  const workers = Array.from({ length: SCORE_POOL }, async () => {
    for (;;) {
      const i = next++;
      if (i >= normalized.length) return;
      if (deadline && Date.now() > deadline) {
        partial = true;
        return;
      }
      scored[i] = await scoreRaw(normalized[i], { cache, notes, staleBatch: true, rawSelf: rawIssues[i]?.self });
    }
  });
  await Promise.all(workers);
  const rows = scored.filter(Boolean);
  rows.sort((a, b) => a.score - b.score || a.rawScore - b.rawScore);
  if (partial) pushNote(notes, `scored ${rows.length} of ${normalized.length} items before the time budget ran out; results are partial`);
  // Loud failure: a row without webUrl renders as a bare key, which Rovo
  // shows as an "Unsupported content" pill — never ship that silently.
  const missingUrl = rows.filter((r) => !r.webUrl).length;
  if (missingUrl > 0) pushNote(notes, `${missingUrl} of ${rows.length} rows have no webUrl; links may not render`);
  return { rows, partial };
}

const toRow = (r) => ({
  key: r.key,
  summary: r.summary,
  webUrl: r.webUrl,
  link: mdLink(r.key, r.webUrl),
  // One pre-rendered line: link, score, verdict, summary — the agent
  // copies this exactly instead of reassembling the row from fields.
  line: `${mdLink(r.key, r.webUrl)} — ${r.score}/100 ${r.verdict} — ${r.summary || r.key}`,
  score: r.score,
  rawScore: r.rawScore,
  verdict: r.verdict,
  confidence: r.confidence,
  incomplete: Boolean(r.incomplete),
  topReasons: r.reasons.slice(0, 3),
});

// Action 1: which issues are riskiest to ship?
// Inputs: projectKey (e.g. "SHIP") or jql (a full JQL string wins over
// projectKey), or the projectKey Rovo supplies in the conversation context.
// No project and no JQL is an error, not a default: defaulting to the
// asker's own items would hide the unowned items, which are exactly the
// riskiest ones. A second query (assignee is EMPTY) is merged in, so
// unowned Low items — which the priority-ordered first query would push
// past the page limit — are scored too.
export async function riskiestIssues(payload) {
  const t0 = Date.now();
  const deadline = t0 + TIME_BUDGET_MS;
  const notes = [];
  const maxResults = Math.min(Math.max(parseInt(payload?.maxResults, 10) || 10, 1), 25);

  // The project on screen, when Rovo supplies it — logged once so a later
  // debugging round can confirm what the context actually carries. The
  // issueKey is logged too: it is the context field that decides whether
  // the "leave empty to use the work item open on screen" promise in the
  // manifest is true (check it from inside an issue view).
  const ctxKey = String(payload?.context?.jira?.projectKey || "").trim().toUpperCase();
  const ctxIssueKey = String(payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  log("riskiest-context", { contextProjectKey: ctxKey || null, contextIssueKey: ctxIssueKey || null, hasJiraContext: Boolean(payload?.context?.jira) });

  const { key: projectKey, error: keyError } = validProjectKey(payload?.projectKey || ctxKey);
  if (keyError) return { error: keyError };
  const customJql = String(payload?.jql || "").trim();
  const jql = customJql
    || (projectKey ? `project = ${projectKey} AND statusCategory != Done ORDER BY priority DESC, updated ASC` : null);
  if (!jql) return { error: "Which project should I score? Give me a project key such as SHIP, or a JQL query." };
  const scope = projectKey ? `project ${projectKey}` : "your JQL query";

  const main = await searchFull(jql, 25, notes);
  if (main.error) return { error: main.error };

  // Unowned prefilter: the first query is priority-ordered, so unowned Low
  // items fall past the page limit. Score them too.
  let unownedIncluded = 0;
  let unownedTruncated = false;
  let unownedJql = null;
  if (projectKey) {
    unownedJql = `project = ${projectKey} AND assignee is EMPTY AND statusCategory != Done ORDER BY updated ASC`;
  } else if (!/\bassignee\b/i.test(customJql)) {
    const stripped = customJql.replace(/\s+ORDER\s+BY\s+.*$/i, "").trim();
    if (stripped) unownedJql = `(${stripped}) AND assignee is EMPTY ORDER BY updated ASC`;
  }
  const byKey = new Map(main.issues.map((i) => [i.key, i]));
  if (unownedJql) {
    const unowned = await searchFull(unownedJql, 25, notes);
    if (!unowned.error) {
      unownedTruncated = unowned.truncated;
      for (const i of unowned.issues) {
        if (!byKey.has(i.key)) {
          byKey.set(i.key, i);
          unownedIncluded += 1;
        }
      }
    } else {
      pushNote(notes, `unowned-item prefilter could not be read: ${unowned.error}`);
    }
  }

  const { rows: scored, partial } = await scoreBatch([...byKey.values()], notes, { deadline });
  logScoreRows(scored);
  const riskiest = scored.slice(0, maxResults).map(toRow);
  const nogoCount = scored.filter((r) => r.verdict === "NO-GO").length;

  // Truncation is computed AFTER the unowned merge, and it lives in the
  // headline, not only in notes — the agent drops notes and copies
  // headlines. The unowned query's truncated flag is checked too: more
  // than 25 unowned items used to be silently cut.
  const mainCount = main.issues.length;
  const truncated = main.truncated || unownedTruncated;
  if (truncated) {
    pushNote(notes, `at least ${mainCount} match by priority; scored ${scored.length} (${mainCount} by priority plus ${unownedIncluded} unowned)${unownedTruncated ? "; unowned items were cut off at 25, more may exist" : ""}`);
  }
  const truncationClause = truncated
    ? ` Partial scan: at least ${mainCount} match by priority; scored ${scored.length} (${mainCount} by priority plus ${unownedIncluded} unowned).`
    : "";

  const headline = scored.length === 0
    ? `No matching work items found in ${scope}. Nothing was scored. Scores cover only work items you can see.`
    : `Riskiest in ${scope}: ${scored[0].key} ${scored[0].score}/100 ${scored[0].verdict} is the weakest visible link; ${nogoCount} of ${scored.length} scored items are NO-GO.${truncationClause} Scores cover only work items you can see.`;

  log("riskiest-issues", { ms: Date.now() - t0, searched: byKey.size, scored: scored.length, withUrl: scored.filter((r) => r.webUrl).length, unownedIncluded, truncated, partial, notes: notes.length });
  return { build: BUILD_ID, headline, riskiest, searchedCount: byKey.size, unownedIncluded, truncated, partial, notes };
}

// Action 2: what's blocking one issue?
// Reads the issue once (full fields), scores it, then scores each OPEN
// blocker with one batched `key in (...)` search — no per-blocker GETs.
// Done blockers are not listed (they block nothing), and blockers the
// asker cannot see are noted, not invented. Blocker rows use toRow, never
// the full reasons/details spread.
export async function blockingIssues(payload) {
  const t0 = Date.now();
  const deadline = t0 + TIME_BUDGET_MS;
  const notes = [];
  // Log the context issueKey: this is the check for whether Rovo supplies
  // the work item open on screen (run this from inside an issue view). If
  // it is absent, the manifest/prompt promise "leave empty to use the work
  // item open on screen" is false and must be removed.
  log("blocking-context", { contextIssueKey: String(payload?.context?.jira?.issueKey || "").trim().toUpperCase() || null, hasJiraContext: Boolean(payload?.context?.jira) });
  const key = String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  if (!key) return { error: "Which work item? Give me a key such as SHIP-12." };

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=${FULL_FIELDS}`);
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
  const raw = await res.json();

  // The issue itself scores through scoreRaw() — the same sequence the
  // scan path uses — so the single-issue answer and the scan answer can
  // never disagree on the same live data.
  const selfRow = await scoreRaw(raw, { notes });
  if (!selfRow.webUrl) pushNote(notes, `${key} has no webUrl; its link may not render`);

  const openKeys = (Array.isArray(selfRow.blockedBy) ? selfRow.blockedBy : [])
    .filter((b) => b?.key && b?.open !== false && b.key.toUpperCase() !== key)
    .map((b) => b.key);
  let blockers = [];
  if (openKeys.length > 0) {
    const found = await searchFull(`key in (${openKeys.join(",")})`, openKeys.length, notes);
    if (found.error) {
      pushNote(notes, `blockers could not be read: ${found.error}`);
    } else {
      const { rows } = await scoreBatch(found.issues, notes, { deadline });
      blockers = rows.map(toRow);
      const seen = new Set(rows.map((r) => r.key));
      for (const k of openKeys) {
        if (!seen.has(k)) pushNote(notes, `blocker ${k} could not be read or is not visible to you`);
      }
    }
  }

  // The headline is based on openKeys (blockers the issue declares), not
  // on blockers (the ones the asker can see): saying "no linked blockers"
  // when a blocker exists but is invisible would be a falsehood.
  const hiddenCount = openKeys.length - blockers.length;
  const worst = blockers.length > 0 ? blockers[0] : null;
  const blockedClause = openKeys.length === 0
    ? "with no linked blockers"
    : `blocked by ${openKeys.length} open item${openKeys.length > 1 ? "s" : ""}${hiddenCount > 0 ? ` (${hiddenCount} not visible to you)` : ""} linked via a 'blocks' link`;
  const headline = worst
    ? `${key} is ${selfRow.score}/100 ${selfRow.verdict}, ${blockedClause}. Weakest visible link: ${worst.key} ${worst.score}/100. Scores cover only work items you can see.`
    : `${key} is ${selfRow.score}/100 ${selfRow.verdict} ${blockedClause}. Scores cover only work items you can see.`;

  log("blocking-issues", { ms: Date.now() - t0, key, blockers: blockers.length, hidden: hiddenCount, withUrl: blockers.filter((b) => b.webUrl).length + (selfRow.webUrl ? 1 : 0), notes: notes.length });
  return {
    build: BUILD_ID,
    headline,
    key,
    summary: selfRow.summary,
    status: selfRow.status,
    webUrl: selfRow.webUrl,
    link: mdLink(key, selfRow.webUrl),
    line: `${mdLink(key, selfRow.webUrl)} — ${selfRow.score}/100 ${selfRow.verdict} — ${selfRow.summary || key}`,
    score: selfRow.score,
    rawScore: selfRow.rawScore,
    verdict: selfRow.verdict,
    confidence: selfRow.confidence,
    incomplete: Boolean(selfRow.incomplete),
    topReasons: selfRow.reasons.slice(0, 3),
    blockers,
    notes,
  };
}

// Action 3: what's blocking this release (a fix version)?
// Weakest-link rule: a release is as ready as its worst OPEN item — one
// open NO-GO item makes the release NO-GO, however many items are Done.
// Done items count as GO (they score 100 by definition) but are reported
// separately from open GO items; items closed as Won't Do, Duplicate,
// Won't Fix, Cannot Reproduce, Declined or Rejected are neither Done nor
// open — they closed without shipping.
export async function releaseVersion(payload) {
  const t0 = Date.now();
  const deadline = t0 + TIME_BUDGET_MS;
  const notes = [];
  const version = String(payload?.version || "").trim().replace(/"/g, "");
  if (!version) return { error: "Which release version? Give me a fix version name such as v2.4." };

  const { key: projectKey, error: keyError } = validProjectKey(payload?.projectKey);
  if (keyError) return { error: keyError };
  // A fix version name alone merges same-named versions across projects;
  // projectKey scopes it to one project when given.
  const jql = projectKey
    ? `project = ${projectKey} AND fixVersion = "${version}" ORDER BY priority DESC, updated ASC`
    : `fixVersion = "${version}" ORDER BY priority DESC, updated ASC`;
  const { issues, truncated, error } = await searchFull(jql, 100, notes);
  if (error) return { error };
  if (issues.length === 0) return { error: `No work items found with fix version "${version}". Check the version name.` };
  if (truncated) pushNote(notes, `at least ${issues.length} items are in ${version}; only the first ${issues.length} were scored`);

  const { rows: scored, partial } = await scoreBatch(issues, notes, { deadline });
  logScoreRows(scored);
  const isDoneRow = (r) => isDoneStatus(r.status, r.statusCategory);
  const isShippedDone = (r) => isDoneRow(r) && !isClosedNotShipped(r.resolution);
  const done = scored.filter(isShippedDone).length;
  const closedNotShipped = scored.filter((r) => isDoneRow(r) && !isShippedDone(r)).length;
  const open = scored.filter((r) => !isDoneRow(r));
  const openGoCount = open.filter((r) => r.verdict === "GO").length;
  const goCount = scored.filter((r) => r.verdict === "GO").length;
  const cautionCount = scored.filter((r) => r.verdict === "CAUTION").length;
  const nogoCount = scored.filter((r) => r.verdict === "NO-GO").length;
  // Weakest link over OPEN items only: Done items never drag a release down.
  const worstOpen = open.length > 0 ? open[0] : null;
  let verdict = !worstOpen ? "GO" : worstOpen.verdict;
  // A weakest-link verdict is only valid on a complete scan: when the
  // search was truncated or the time budget cut scoring short, an unscored
  // NO-GO can sit outside the sample — so the verdict is Provisional, and
  // never GO on a partial scan.
  const provisional = truncated || partial;
  if (provisional && verdict === "GO") verdict = "CAUTION";
  const provisionalPrefix = provisional
    ? truncated
      ? `Provisional (scored ${scored.length} of at least ${issues.length}): `
      : `Provisional (scored ${scored.length} of ${issues.length}): `
    : "";
  const worst5 = open.slice(0, 5).map(toRow);

  const shippedClause = `${done} Done item${done === 1 ? "" : "s"} shipped${closedNotShipped ? `; ${closedNotShipped} closed without shipping` : ""}`;
  // An incomplete row is an owned item whose assignee read failed after
  // retries: its workload signal is unknown, so a GO on it is unverified
  // (a genuinely overloaded assignee would have deducted points). The
  // verdict stands — no cap — the headline discloses the gap instead, so
  // the agent says the GO is unverified rather than presenting it as a
  // clean bill of health.
  const incompleteOpen = open.filter((r) => r.incomplete).length;
  const incompleteClause = incompleteOpen > 0 ? " (some signals could not be read)" : "";
  const headline = worstOpen
    ? `${provisionalPrefix}Release ${version} is ${verdict} — weakest visible link: ${worstOpen.key} ${worstOpen.score}/100. ${openGoCount} of ${open.length} open items are GO; ${shippedClause}${incompleteClause}. Counts cover only work items you can see.`
    : `${provisionalPrefix}Release ${version} is ${verdict} — no open items. ${shippedClause}${incompleteClause}. Counts cover only work items you can see.`;

  log("release-version", { ms: Date.now() - t0, version, total: issues.length, verdict, provisional, withUrl: scored.filter((r) => r.webUrl).length, notes: notes.length });
  return {
    build: BUILD_ID,
    headline,
    release: version,
    total: issues.length,
    done,
    open: open.length,
    openGoCount,
    closedNotShipped,
    goCount,
    cautionCount,
    nogoCount,
    verdict,
    provisional,
    worst5,
    searchedCount: issues.length,
    notes,
  };
}

// Action 4: who is overloaded?
// Optional input: team (name or part of it). Defaults to the asker's first
// team. Counts open items per member from the Teamwork Graph; >10 open is
// overloaded, >20 is severely overloaded (same bands as the scoring engine).
// This action returns NO verdict — overload is a workload fact, not a
// ship verdict, and the agent must not lead with one. Counts may be lower
// bounds (paging stops past 20); the headline says how many members were
// checked, and notes flag any count that may be incomplete.
export async function teamOverload(payload) {
  const t0 = Date.now();
  const notes = [];
  const asked = String(payload?.team || "").trim();
  const askerId = askerOf(payload);
  if (!askerId) return { error: "I could not tell who is asking. Give me a team name." };
  // Teamwork Graph reads in this action stop retrying after
  // TWG_DEADLINE_MS from the action start (round 7).
  const twgDeadline = t0 + TWG_DEADLINE_MS;

  // Find the team through the same teamFor() suggest-owner uses: an
  // empty first read is retried, never believed at once (round 6 — the
  // overload path shared the latent empty-read handling). The list is
  // deterministically sorted by team id, so a named team always
  // resolves to the same one. A partial list is noted, never silently
  // trusted to pick the team (round 7).
  const { teams, error: teamsErr, incomplete: teamsIncomplete } = await teamFor(askerId, { deadline: twgDeadline });
  if (teamsErr) return { error: `teams could not be read: ${teamsErr}` };
  if (teamsIncomplete) pushNote(notes, "team list may be incomplete");
  let pool = teams;
  if (asked) pool = pool.filter((t) => t.name.toLowerCase().includes(asked.toLowerCase()));
  if (pool.length === 0) return { error: asked ? `No team matching "${asked}" found among your teams.` : "You do not belong to any Atlassian team I can see." };
  const team = pool[0];

  const membersRes = await twgAll("teamMembers", Q.teamMembers, { teamAri: team.id }, "atlassianTeamMembers", 4, { deadline: twgDeadline });
  if (!membersRes.ok) return { error: `members of ${team.name} could not be read: ${membersRes.error}` };
  if (!membersRes.complete) pushNote(notes, "member list may be incomplete");
  // An empty member list with no error is "could not read", never
  // "nobody is overloaded (0 members checked)" — the fail-open Claude
  // caught in round 6: rows would be empty and the headline would
  // claim nobody is above the limit on evidence of nobody at all.
  if (membersRes.nodes.length === 0) return { error: `members of ${team.name} could not be read (the team came back empty).` };

  const rows = [];
  let failedReads = 0;
  let consecutiveFailures = 0;
  for (let i = 0; i < membersRes.nodes.length; i++) {
    const m = membersRes.nodes[i];
    const { count, open, lowerBound, error } = await assignedTo(m.accountId, notes, 4, { deadline: twgDeadline });
    const name = m.name || (await personName(m.accountId));
    if (error) {
      // A failed read is NOT zero open items — that is the empty-plus-
      // errors trap. The member is listed with openCount null and
      // unreadable, and the headline says how many could not be read.
      failedReads += 1;
      consecutiveFailures += 1;
      rows.push({
        name,
        openCount: null,
        overloaded: false,
        severelyOverloaded: false,
        lowerBound: false,
        unreadable: true,
        openItems: [],
      });
      // Circuit breaker (round 7): after 2 consecutive failures, stop
      // reading the rest — during an outage every further read fails
      // the same way. The note says how many members were not checked,
      // so the "(N members checked)" headline stays honest.
      if (consecutiveFailures >= BREAKER_FAILURES && i + 1 < membersRes.nodes.length) {
        const unchecked = membersRes.nodes.length - i - 1;
        pushNote(notes, `stopped reading workloads after repeated failures (${unchecked} member${unchecked > 1 ? "s" : ""} not checked)`);
        break;
      }
      continue;
    }
    consecutiveFailures = 0;
    rows.push({
      name,
      openCount: count,
      overloaded: count > 10,
      severelyOverloaded: count > 20,
      lowerBound,
      openItems: open.map((w) => ({ key: w.key, summary: w.summary, status: w.status?.name || null, webUrl: w.webUrl, link: mdLink(w.key, w.webUrl) })),
    });
  }
  // Unreadable members sort last (null counts as -1), never as zero-load.
  rows.sort((a, b) => (b.openCount ?? -1) - (a.openCount ?? -1));

  const overloaded = rows.filter((r) => r.overloaded);
  // No per-member names or account IDs in logs (PRIVACY.md: no personal
  // data retention) — maxOpen and failedReads instead.
  const maxOpen = rows.reduce((m, r) => (typeof r.openCount === "number" ? Math.max(m, r.openCount) : m), null);
  const checkedClause = `(${rows.length} members checked${failedReads > 0 ? `; ${failedReads} could not be read` : ""})`;
  const headline = overloaded.length === 0
    ? `${team.name}: nobody is above 10 open items ${checkedClause}. Counts include only work items you can see.`
    : overloaded.length === 1
      ? `${team.name}: ${overloaded[0].name} is overloaded with ${overloaded[0].openCount} open items ${checkedClause}. Counts include only work items you can see.`
      : `${team.name}: ${overloaded.map((r) => `${r.name} (${r.openCount})`).join(", ")} are overloaded ${checkedClause}. Counts include only work items you can see.`;

  log("team-overload", { ms: Date.now() - t0, team: team.name, members: rows.length, overloaded: overloaded.length, maxOpen, failedReads, notes: notes.length });
  return { build: BUILD_ID, headline, team: team.name, members: rows, notes };
}

// The asker's or reporter's visible teams, via the same
// team-membership path teamOverload uses. Returns { teams, team, count,
// error, incomplete }: `teams` is the FULL list, sorted deterministically
// by team id — the old code took whichever team the graph returned
// first, so a reporter in 20 teams got an arbitrary one, and asking
// twice could give two different teams; `team` is teams[0] for callers
// that only need one; `count` is teams.length (-1 when the call
// errored); `incomplete` is true when twgAll stopped early (a later
// page failed), so a partial list never silently decides teams[0] —
// the caller notes it (round 7). Never touches notes itself — the
// caller decides whether a failed or partial read is worth a note (a
// reporter read that fails while the asker fallback succeeds is one
// note, not a headline).
//
// An empty result is RETRIED, not believed at once: the Teamwork Graph
// can answer a rate-limited call with zero rows and no error (see
// twg.js), which reads exactly like "this person has no teams" — and
// live, suggest-owner once answered "could not find a team" for a user
// team-overload finds teams for, five times in a row, while the old
// code logged nothing on that path so the run could not say whether
// the reporter id, the asker id, or the graph call was at fault. So an
// empty first page is treated as "could not read" and retried twice
// before the function concludes the user has no visible teams. A user
// with genuinely no teams costs two extra fast calls; a rate-limited
// user gets their teams. A failed call (ok:false) is NOT retried here
// — twg() already retries transient errors internally, and a hard
// error is reported as an error, never silently re-read as empty. The
// backoff is on the same scale as twg()'s own transient retries
// (~1.2s total): a rate-limited empty read needs a real pause, not a
// 150ms tap. This retry is ONLY for team membership — you cannot retry
// every zero (see the corroboration in suggestOwner, which verifies a
// 0 against Jira instead of re-reading it).
async function teamFor(accountId, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await twgAll("userTeams", Q.userTeams, { userId: userAri(accountId) }, "atlassianUserInTeams", 4, opts);
    if (!res.ok) return { teams: [], team: null, count: -1, error: res.error, incomplete: true };
    const teams = res.nodes.map((t) => ({ id: t.id, name: t.displayName })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    if (teams.length > 0) return { teams, team: teams[0], count: teams.length, error: null, incomplete: !res.complete };
    if (attempt >= 2) return { teams: [], team: null, count: 0, error: null, incomplete: !res.complete };
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
}

// The person asking, for the team fallback: Rovo puts the chatting user
// in payload.context.accountId (the same source teamOverload uses). If
// that is absent, the suggest-owner fallback would silently never run —
// team-overload errors loudly in that case, suggest-owner used to fall
// through to the no-team headline — so resolve the asker from Jira
// itself (GET /rest/api/3/myself, read:jira-user scope, already held)
// instead of guessing. Returns { accountId, fromContext }.
async function askerIdForSuggest(payload) {
  const ctx = askerOf(payload);
  if (ctx) return { accountId: ctx, fromContext: true };
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
    if (res.ok) {
      const me = await res.json();
      if (me?.accountId) return { accountId: me.accountId, fromContext: false };
    }
  } catch { /* fall through to null */ }
  return { accountId: null, fromContext: false };
}

// Resolve a roster of accountIds to the members who can actually own
// work, in one Jira call per page: GET /rest/api/3/user/bulk?accountId=...
// Keeps only accountType === "atlassian" and active === true — the same
// filter findPerson already uses. Returns { eligible, error }: eligible
// is a Set of verified ids, or null when the call itself failed. An id
// the bulk call does not return is NOT verified and is excluded: an
// unverifiable member is never suggested. Never detects bots by name —
// config-fy26-bot was suggested live on MOBL-73, and a name check would
// miss the next bot with a human name.
//
// Two things the round-6 version got wrong (round 7, verified against
// the Jira docs): the endpoint returns a PageBeanUser — { values,
// isLast, maxResults, startAt, total } — not a bare array, so the old
// code read `values` as nothing and silently excluded EVERY member on
// a real site; and the page size is not the roster size, so the call
// is paged with startAt until isLast (the docs sample shows maxResults
// 100 by default — ask for 100 explicitly and page anyway, so a
// server-side cap below that can never silently drop members).
//
// And the live 8 Dec failure (round 8): the query string was built by
// hand (`accountId=...&accountId=...&startAt=...`) and interpolated
// into `route` as ONE value — but `route` percent-encodes every
// interpolated value once the template passes `?`, so Jira received
// one garbage parameter (`accountId%3D...%26...`) and no accountId
// params at all, and answered 400. The bulk call therefore failed on
// every live run while every test stayed green (the test double's
// fakeRoute was a naive concat that never encoded anything). The
// params below are a URLSearchParams, which `route` passes through
// via .toString() unencoded — the only interpolation shape that
// survives `route` with more than one query parameter. Every other
// `route` call in this codebase interpolates single values, which
// encoding handles correctly; this was the only whole-string one.
async function resolveMemberTypes(accountIds) {
  if (accountIds.length === 0) return { eligible: new Set(), error: null };
  const byId = new Map();
  let startAt = 0;
  for (;;) {
    // URLSearchParams, not a hand-built string: `route` encodes a plain
    // string interpolation (see above) but passes a URLSearchParams
    // through via .toString().
    const params = new URLSearchParams();
    for (const id of accountIds) params.append("accountId", id);
    params.set("startAt", String(startAt));
    params.set("maxResults", "100");
    let res;
    try {
      res = await api.asUser().requestJira(route`/rest/api/3/user/bulk?${params}`);
    } catch (e) {
      log("user-bulk", { requested: accountIds.length, returned: 0, eligible: 0, failed: true });
      return { eligible: null, error: String(e?.message || e) };
    }
    if (!res.ok) {
      log("user-bulk", { requested: accountIds.length, returned: 0, eligible: 0, failed: true, status: res.status });
      return { eligible: null, error: `user bulk lookup failed (${res.status})` };
    }
    const json = await res.json();
    // Defensive: the endpoint documents a PageBeanUser, but accept a
    // bare array too (older clients / test doubles return one).
    const values = Array.isArray(json) ? json : (Array.isArray(json?.values) ? json.values : []);
    const isLast = Array.isArray(json) ? true : json?.isLast !== false;
    for (const u of values) if (u?.accountId) byId.set(u.accountId, u);
    if (isLast || values.length === 0) break;
    startAt += values.length;
  }
  const eligible = new Set();
  for (const id of accountIds) {
    const u = byId.get(id);
    if (u && u.accountType === "atlassian" && u.active) eligible.add(id);
  }
  // Counts and flags only — no accountIds or names (PRIVACY.md). This
  // line is the live evidence for the next bulk failure: the 8 Dec run
  // logged nothing here, so the 400 hid behind a headline warning.
  log("user-bulk", { requested: accountIds.length, returned: byId.size, eligible: eligible.size, failed: false });
  return { eligible, error: null };
}

// Count a member's open work against Jira itself: `assignee = <id>
// AND statusCategory != Done`, maxResults=11, as the asker. Returns
// { jiraCount, lowerBound, error, statusClass }: jiraCount is the
// number of open items Jira returned (null when the check failed);
// lowerBound is true when the count hit the 11 cap — /search/jql has
// no total, so 11 rows means "at least 11", never "exactly 11". The
// caller takes max(graph, Jira): a lower Jira count never lowers the
// graph count (fail toward higher load), a higher one raises it —
// Ryan Lee live, 8 Dec: the graph said 0, Jira sees 20 open items,
// so his count becomes "at least 11", over the limit. Never throws.
//
// One retry, for network errors, 429 and 5xx only (round 9): the r5.8
// checkedIds set stopped any retry, so one transient error became a
// permanent "unverified" and looked systematic. A 400 is not retried
// — it is a bad query, and retrying it only burns the budget.
//
// AccountIds come from the Teamwork Graph, but JQL is still built by
// string interpolation — validate the id against a safe pattern first
// so a hostile or malformed value can never break out of the quoted
// literal (round 8). Atlassian accountIds are alphanumerics plus ':'
// '.' '_' '-' (e.g. "712020:151070dc-a267-499e-971d-ea19a69b41b7").
// Anything else fails the check like a failed read: the candidate is
// kept and the response is flagged incomplete, never guessed.
const SAFE_ACCOUNT_ID = /^[A-Za-z0-9:._-]+$/;
// The corroboration count cap: one page of 11 rows. At the cap the
// count is a lower bound ("at least 11") and the member is over the
// 10-item limit — never display "11 open items" as an exact count.
const CORROBORATION_LIMIT = 11;
async function corroborateCount(accountId) {
  if (!SAFE_ACCOUNT_ID.test(String(accountId ?? ""))) {
    return { jiraCount: null, lowerBound: false, error: "invalid accountId", statusClass: "invalid-id" };
  }
  const jql = `assignee = "${accountId}" AND statusCategory != Done`;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${CORROBORATION_LIMIT}&fields=key`);
    } catch (e) {
      // A network throw is retried once, then reported as a
      // network-class check error.
      if (attempt === 0) continue;
      return { jiraCount: null, lowerBound: false, error: "Jira search failed (network error)", statusClass: "network" };
    }
    if (!res.ok) {
      const statusClass = res.status === 429 ? "429" : res.status >= 500 ? "5xx" : res.status >= 400 ? "4xx" : `http-${res.status}`;
      if (attempt === 0 && (res.status === 429 || res.status >= 500)) continue;
      return { jiraCount: null, lowerBound: false, error: `Jira search failed (${res.status})`, statusClass };
    }
    let json;
    try {
      json = await res.json();
    } catch (e) {
      if (attempt === 0) continue;
      return { jiraCount: null, lowerBound: false, error: "Jira search failed (unreadable response)", statusClass: "network" };
    }
    const n = (json.issues || []).length;
    return { jiraCount: n, lowerBound: n >= CORROBORATION_LIMIT, error: null, statusClass: null };
  }
}

// Ordered candidate teams for suggest-owner, each with the source label
// it would be picked under. Named team: only the matches for the name
// the user gave — falling through to an unnamed team would override an
// explicit choice. Otherwise: shared teams first, then reporter-only,
// then asker-only (the same priority as the old single pick), deduped
// by id and capped at 3 attempts. The cap bounds the round-7
// fall-through: a deterministically unusable team (no eligible members
// after the bot/inactive filter) tries the next one. A read error never
// falls through — the Dec 8 outage was global, so the next team would
// fail the same way, and silently switching teams changes what the
// suggestion means. `considered` is the size of the list the entry came
// from, for the headline ("1 of 20 teams").
function suggestTeamQueue({ askedTeam, reporterTeams, askerTeams, sharedTeams, samePerson }) {
  if (askedTeam) {
    const union = [...reporterTeams, ...askerTeams.filter((t) => !reporterTeams.some((r) => r.id === t.id))];
    const match = union.filter((t) => t.name.toLowerCase().includes(askedTeam.toLowerCase()));
    return match.slice(0, 3).map((t) => ({ team: t, source: "named", considered: match.length }));
  }
  if (samePerson) return reporterTeams.slice(0, 3).map((t) => ({ team: t, source: "reporter", considered: reporterTeams.length }));
  const seen = new Set();
  const queue = [];
  for (const [list, source] of [[sharedTeams, "shared"], [reporterTeams, "reporter"], [askerTeams, "asker"]]) {
    for (const t of list) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      queue.push({ team: t, source, considered: list.length });
    }
  }
  return queue.slice(0, 3);
}

// One pre-rendered candidate line: name, final count, and — when the
// Jira check changed the story — why. A corrected count carries the
// split wording (round 9): "Teamwork Graph showed M; Jira shows N".
// A failed check keeps the graph count (the best estimate) but flags
// it: "check failed; workload unverified". An unreadable workload
// carries no count at all. The line is built from the row's FINAL
// fields, so callers rebuild it after corroboration changes a count —
// never hand-edit a line built from a stale count.
const candidateLine = (r) => {
  if (r.unreadable) return `${r.name} — workload could not be read`;
  const count = `${r.lowerBound ? "at least " : ""}${r.openCount} open item${r.openCount === 1 ? "" : "s"}`;
  const over = r.overLimit ? " (over the 10-item limit)" : "";
  const corrected = r.corrected ? ` (Teamwork Graph showed ${r.twgCount}; Jira shows ${r.jiraLowerBound ? "at least " : ""}${r.jiraCount})` : "";
  const failed = r.checkFailed ? " — check failed; workload unverified" : "";
  return `${r.name} — ${count}${over}${corrected}${failed}`;
};

// Action 5: who should own this unowned issue?
// A GET SUGGESTION, not an assignment: it never assigns anyone, needs
// no write scope and no confirmation flow — the agent suggests, a human
// assigns. It answers "who should own this issue?" by finding the
// reporter's team (asker's team as fallback — the asker is usually on
// the same team), counting every member's open items through the same
// assignedWorkOpen() the overload path uses, excluding anyone above 10
// open items, and returning the member with the lowest current load.
// The person is called the "lowest current load", never the "best
// owner": load is the only thing measured here, not skill or fit.
// Returns a headline (verbatim, with the visibility caveat), the
// suggestion as a pre-rendered `line` the agent copies exactly, and
// the top 5 candidates with their counts, so the suggestion is
// auditable. A failed member read after retries flags the response
// `incomplete` and adds "(some signals could not be read)" to the
// headline — the same guard as the release headline.
export async function suggestOwner(payload) {
  const t0 = Date.now();
  const notes = [];
  // Teamwork Graph reads in this action stop retrying after
  // TWG_DEADLINE_MS from the action start (round 7).
  const twgDeadline = t0 + TWG_DEADLINE_MS;
  // Log the context issueKey, as blockingIssues does: this is the check
  // for whether Rovo supplies the work item open on screen.
  log("suggest-context", { contextIssueKey: String(payload?.context?.jira?.issueKey || "").trim().toUpperCase() || null, hasJiraContext: Boolean(payload?.context?.jira) });
  const key = String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  if (!key) return { error: "Which work item? Give me a key such as SHIP-12." };

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=${FULL_FIELDS}`);
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
  const raw = await res.json();
  const issue = normalizeJiraIssue(raw);
  // The issue itself scores through scoreRaw() — the same sequence the
  // scan path uses — so the suggestion carries the same score the panel
  // and the scan show for it.
  const selfRow = await scoreRaw(raw, { notes });

  const visibility = "Counts include only work items you can see.";
  const base = {
    build: BUILD_ID,
    key,
    summary: selfRow.summary,
    status: selfRow.status,
    webUrl: selfRow.webUrl,
    link: mdLink(key, selfRow.webUrl),
    line: `${mdLink(key, selfRow.webUrl)} — ${selfRow.score}/100 ${selfRow.verdict} — ${selfRow.summary || key}`,
    score: selfRow.score,
    rawScore: selfRow.rawScore,
    verdict: selfRow.verdict,
    confidence: selfRow.confidence,
    incomplete: Boolean(selfRow.incomplete),
    topReasons: selfRow.reasons.slice(0, 3),
  };

  // A Done item needs no owner, and an item with an active owner needs
  // no suggestion — a deactivated assignee counts as unowned, same
  // definition the scoring signals use.
  if (isDoneStatus(issue.status, issue.statusCategory)) {
    return { ...base, headline: `${key} is Done. No owner suggestion needed. ${visibility}`, team: null, suggestion: null, candidates: [], notes };
  }
  if (hasActiveOwner(issue)) {
    const ownerName = issue.assignee.displayName || issue.assignee.accountId;
    return { ...base, headline: `${key} already has an owner (${ownerName}). No suggestion needed. ${visibility}`, team: null, suggestion: null, candidates: [], notes };
  }

  // The team the suggestion comes from, in priority order:
  //   1. the team the user named (payload.team), resolved against the
  //      teams the reporter and the asker can both see;
  //   2. a team shared by the reporter and the asker — the new owner
  //      should sit with people both of them work with;
  //   3. the reporter's first team (deterministic by team id);
  //   4. the asker's first team, when the reporter has no visible team.
  // The old code only ran the reporter lookup and fell back to the
  // asker when it found nothing — and the asker fallback silently never
  // ran when Rovo supplied no accountId, which is how the Dec 8 live
  // failure answered "could not find a team" five times for a user
  // team-overload finds teams for. Both lookups now run through
  // teamFor (empty results retried), and the asker id comes from
  // /myself when the payload carries none, so the fallback always has
  // an id to run with. When reporter and asker are the same person
  // there is no "shared" distinction — the reporter list is the list.
  //
  // Diagnostic note (Dec 8): this block once answered "could not find
  // a team" for a user team-overload finds teams for, and logged
  // nothing on that path — so the run could not say whether the
  // reporter id, the asker id, or the graph call was at fault. The
  // suggest-team line below records booleans and counts only (no
  // accountIds or names, per PRIVACY.md): reporterHasId / askerHasId /
  // askerFromContext / sameId say which ids the lookups ran with
  // (askerFromContext is false when the id came from /myself — the Dec
  // 8 line contradicted itself on exactly this flag, reading
  // askerHasId:false next to askerFromContext:true, because the asker
  // lookup had not run at all and the default said true), reporterTeams
  // / askerTeams / sharedTeams say what each lookup found (-1 = the
  // call errored), and teamSource says which list the team came from.
  // The no-team return below also logs a suggest-owner outcome line, so
  // a failed suggestion is visible in forge logs like a successful one.
  const reporter = issue.reporter;
  const reporterId = reporter?.accountId || null;
  const { accountId: askerId, fromContext: askerFromContext } = await askerIdForSuggest(payload);
  const samePerson = Boolean(reporterId) && reporterId === askerId;
  let reporterTeams = [];
  let reporterErr = null;
  let reporterIncomplete = false;
  if (reporterId) {
    const r = await teamFor(reporterId, { deadline: twgDeadline });
    reporterTeams = r.teams;
    reporterErr = r.error;
    reporterIncomplete = r.incomplete;
  }
  let askerTeams = [];
  let askerErr = null;
  let askerIncomplete = false;
  if (askerId && !samePerson) {
    const a = await teamFor(askerId, { deadline: twgDeadline });
    askerTeams = a.teams;
    askerErr = a.error;
    askerIncomplete = a.incomplete;
  } else if (askerId) {
    askerTeams = reporterTeams;
    askerErr = reporterErr;
    askerIncomplete = reporterIncomplete;
  }
  // A partial team list never silently decides the pick (round 7):
  // a page that failed can hide the team that would have been first
  // by id, so the headline says the list may be incomplete.
  if (reporterIncomplete || askerIncomplete) pushNote(notes, "team list may be incomplete");
  const sharedTeams = reporterTeams.filter((t) => askerTeams.some((a) => a.id === t.id));
  const askedTeam = String(payload?.team || "").trim();
  const queue = suggestTeamQueue({ askedTeam, reporterTeams, askerTeams, sharedTeams, samePerson });

  // The suggest-team diagnostic (round 7: teamSource is the FINAL
  // team's source, logged once the team is resolved — the old code
  // logged it before the pick, which is how the Dec 8 line read
  // askerHasId:false next to askerFromContext:true). Booleans and
  // counts only, no accountIds or names (PRIVACY.md). Every early
  // return below logs a suggest-owner outcome line too, so a failed
  // suggestion is visible in forge logs like a successful one.
  const teamDiag = {
    key,
    reporterHasId: Boolean(reporterId),
    askerHasId: Boolean(askerId),
    askerFromContext,
    sameId: reporterId && askerId ? reporterId === askerId : null,
    reporterTeams: reporterErr ? -1 : reporterTeams.length,
    reporterErr,
    askerTeams: askerErr ? -1 : askerTeams.length,
    askerErr,
    sharedTeams: sharedTeams.length,
  };
  const logTeamDiag = (teamSource) => log("suggest-team", { ...teamDiag, teamSource });
  const logOutcome = (teamName, suggested, candidates, failedReads) =>
    log("suggest-owner", { ms: Date.now() - t0, key, team: teamName, suggested, candidates, failedReads, notes: notes.length });

  if (queue.length === 0) {
    logTeamDiag(null);
    if (askedTeam) {
      logOutcome(null, false, 0, 0);
      return { error: `No team matching "${askedTeam}" found among the reporter's and your teams.` };
    }
    logOutcome(null, false, 0, 0);
    return { ...base, headline: `No team found for ${reporter?.displayName || key} to suggest an owner from; this may be a temporary read problem. ${visibility}`, team: null, suggestion: null, candidates: [], notes };
  }

  // Resolve the team AND its eligible members, falling through only
  // when a team is deterministically unusable — no eligible members
  // after the bot/inactive filter (cap 3 attempts, the queue's length).
  // A read error returns immediately: the Dec 8 outage was global, so
  // the next team would fail the same way, and silently switching teams
  // changes what the suggestion means. A partial member list also
  // returns instead of falling through: members missing from the list
  // could include an eligible one, so "no eligible members" cannot be
  // concluded from it.
  let team = null;
  let teamSource = null; // "named" | "shared" | "reporter" | "asker"
  let teamsConsidered = 0;
  let members = [];
  const triedUnusable = [];
  for (const entry of queue) {
    const mRes = await twgAll("teamMembers", Q.teamMembers, { teamAri: entry.team.id }, "atlassianTeamMembers", 4, { deadline: twgDeadline });
    if (!mRes.ok) {
      logTeamDiag(entry.source);
      logOutcome(entry.team.name, false, 0, 0);
      return { ...base, headline: `Members of ${entry.team.name} could not be read. ${visibility}`, team: entry.team.name, suggestion: null, candidates: [], notes };
    }
    if (!mRes.complete) pushNote(notes, "member list may be incomplete");
    // An empty member list with no error is "could not read", never a
    // suggestion from nobody — the same fail-open as team-overload
    // (round 6): with no members the rows would be empty and the
    // headline would claim no owner can be suggested on evidence of
    // nobody at all. The wording says the team came back empty, so
    // it cannot be confused with the roster going empty AFTER the
    // bot/inactive filter (round 8) — a team with no members at all
    // is a different fact from members existing but none eligible.
    if (mRes.nodes.length === 0) {
      logTeamDiag(entry.source);
      logOutcome(entry.team.name, false, 0, 0);
      return { ...base, headline: `Members of ${entry.team.name} could not be read (the team came back empty). ${visibility}`, team: entry.team.name, suggestion: null, candidates: [], notes };
    }

    // Bots and inactive accounts are never suggested: a bot with 0 open
    // items would otherwise rank first (config-fy26-bot was suggested
    // live on MOBL-73), and a deactivated person with 0 items the same.
    // The Teamwork Graph person node carries no account type — the
    // curated teamMembers query only selects accountId and name, and no
    // published schema shows an account-type field on AtlassianUser — so
    // resolve the roster once through Jira itself (GET
    // /rest/api/3/user/bulk, paged, values/isLast) and keep only
    // accountType === "atlassian" and active === true, the same filter
    // findPerson already uses. This runs BEFORE the workload reads, so
    // ineligible members cost no graph calls at all. An id the bulk call
    // does not return is NOT verified and is excluded: an unverifiable
    // member is never suggested.
    //
    // If the bulk call itself fails, there is NO suggestion at all — not
    // the old round-7 behaviour of keeping the roster unfiltered with a
    // headline warning. Live evidence, 8 Dec: the bulk call failed on
    // every run (the whole query string was percent-encoded by `route`,
    // so Jira answered 400), the roster was kept, and config-fy26-bot
    // was suggested as the owner — the warning in the headline did not
    // stop the bot being THE suggestion, which is exactly the failure
    // the filter exists to prevent. A suggestion over unverified members
    // is worse than no suggestion. The failure is a Jira-side failure,
    // not team-specific, so there is no point trying the next team.
    const { eligible, error: bulkError } = await resolveMemberTypes(mRes.nodes.map((m) => m.accountId));
    if (!eligible) {
      pushNote(notes, `member types could not be verified (${bulkError})`);
      logTeamDiag(entry.source);
      logOutcome(entry.team.name, false, 0, 0);
      return { ...base, headline: `Member types on ${entry.team.name} could not be verified, so no owner can be suggested. ${visibility}`, team: entry.team.name, suggestion: null, candidates: [], notes };
    }
    const skipped = mRes.nodes.filter((m) => !eligible.has(m.accountId));
    const eligibleMembers = mRes.nodes.filter((m) => eligible.has(m.accountId));
    if (skipped.length > 0) pushNote(notes, `${skipped.length} member${skipped.length > 1 ? "s" : ""} skipped (bot, inactive, or unverifiable accounts cannot be suggested as owners)`);
    if (eligibleMembers.length === 0) {
      if (!mRes.complete) {
        // The roster went empty AFTER the bot/inactive filter, on a
        // list a failed page left partial — members missing from it
        // could include an eligible one, so unusability cannot be
        // concluded. The wording must not collide with "the team came
        // back empty" above (no members at all): the roster here is
        // not empty, only the eligible subset of a partial list is.
        logTeamDiag(entry.source);
        logOutcome(entry.team.name, false, 0, 0);
        return { ...base, headline: `Members of ${entry.team.name} could not be read (no eligible members in the partial list). ${visibility}`, team: entry.team.name, suggestion: null, candidates: [], notes };
      }
      triedUnusable.push(entry.team.name);
      continue;
    }
    team = entry.team;
    teamSource = entry.source;
    teamsConsidered = entry.considered;
    members = eligibleMembers;
    break;
  }
  if (!team) {
    logTeamDiag(null);
    logOutcome(null, false, 0, 0);
    return { ...base, headline: `No active members on ${triedUnusable.join(", ")} to suggest an owner from. ${visibility}`, team: null, suggestion: null, candidates: [], notes };
  }
  logTeamDiag(teamSource);
  if (teamSource === "asker" && reporterErr) pushNote(notes, `reporter's teams could not be read (${reporterErr}); used your teams instead`);

  // One count per member, from the same assignedWorkOpen() the overload
  // path uses (promise-memoized, statusCategory-based, early-exit above
  // 20). A failed read is NOT zero — the member is unreadable and the
  // response is flagged incomplete. A lower-bound count is a minimum,
  // not an exact number: it still ranks, but the candidate row says
  // "at least N".
  const rows = [];
  let failedReads = 0;
  let consecutiveFailures = 0;
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    const { count, lowerBound, error } = await assignedTo(m.accountId, notes, 4, { deadline: twgDeadline });
    const name = m.name || (await personName(m.accountId));
    // A person has no link in the Teamwork Graph node (unlike a work
    // item, which carries webUrl), so the line uses the plain name —
    // never an invented profile URL.
    if (error) {
      failedReads += 1;
      consecutiveFailures += 1;
      const row = { name, accountId: m.accountId, openCount: null, twgCount: null, jiraCount: null, lowerBound: false, jiraLowerBound: false, corrected: false, checkFailed: false, unreadable: true, overLimit: false, link: name };
      row.line = candidateLine(row);
      rows.push(row);
      // Circuit breaker (round 7): after 2 consecutive failures, stop
      // reading the rest — during an outage every further read fails
      // the same way. The note says how many members were not checked,
      // so the "(N members checked)" headline stays honest.
      if (consecutiveFailures >= BREAKER_FAILURES && i + 1 < members.length) {
        const unchecked = members.length - i - 1;
        pushNote(notes, `stopped reading workloads after repeated failures (${unchecked} member${unchecked > 1 ? "s" : ""} not checked)`);
        break;
      }
      continue;
    }
    consecutiveFailures = 0;
    const row = {
      name,
      accountId: m.accountId,
      // openCount is the graph count for now; corroboration below can
      // only raise it (max(graph, Jira)), never lower it. twgCount
      // keeps the original graph count for the correction wording.
      openCount: count,
      twgCount: count,
      jiraCount: null,
      lowerBound,
      jiraLowerBound: false,
      corrected: false,
      checkFailed: false,
      unreadable: false,
      overLimit: count > OVERLOAD_LIMIT,
      link: name,
    };
    row.line = candidateLine(row);
    rows.push(row);
  }
  // Readable members first, lightest load first; ties break by name,
  // then accountId, so the same data always suggests the same person.
  // Unreadable or unverified members sort last (null counts as
  // Infinity), never as zero-load — a member whose workload could not
  // be read must never outrank a member with 0 real open items.
  // The comparator is reused after the corroboration loop below: a
  // flip changes a count to null, which changes the order.
  const byLoad = (a, b) => (a.openCount ?? Infinity) - (b.openCount ?? Infinity) || String(a.name).localeCompare(String(b.name)) || String(a.accountId).localeCompare(String(b.accountId));
  rows.sort(byLoad);

  // Corroborate EVERY displayed candidate against Jira (round 9):
  // the ranking among non-zeros used to rely on the graph alone, so
  // Jennifer's "3" could really be 6 and rank below Emma. One
  // parallel pass per round over the displayed five (five
  // maxResults=11 queries run in parallel — they cost little);
  // repeat while a count change promotes a new uncorroborated member
  // into the displayed five. The loop always terminates: every pass
  // checks at least one new id, and there are only as many members
  // as the roster holds.
  //
  // A member whose Jira count exceeds the graph count is NOT dropped
  // any more (the r5.6–r5.8 behaviour) — it ranks with max(graph,
  // Jira): Cassi ranks with her real load instead of being "skipped",
  // and Ryan (Jira 20, capped at 11) ranks as "at least 11", over
  // the limit. A lower Jira count never lowers the graph count —
  // fail toward higher load. A failed check keeps the candidate at
  // its graph count and flags the response incomplete.
  //
  // Two sets track what the checks establish, so the tie wording can
  // count only verified counts (round 8): checkedIds is every id
  // corroborateCount was called for; verifiedIds is the subset whose
  // check ran clean. A count that was never corroborated must not
  // inflate a tie — Cassi proved a graph 0 can be false, and round 9
  // proved the same for non-zero counts.
  let incomplete = failedReads > 0 || Boolean(selfRow.incomplete);
  let corroborationFailed = false;
  let correctedCount = 0;
  let contradicted = 0;
  let checkErrors = 0;
  const errorClasses = {};
  const checkedIds = new Set();
  const verifiedIds = new Set();
  for (;;) {
    rows.sort(byLoad);
    const pending = rows.slice(0, 5).filter((r) => !r.unreadable && !checkedIds.has(r.accountId));
    if (pending.length === 0) break;
    const results = await Promise.all(pending.map(async (row) => ({ row, check: await corroborateCount(row.accountId) })));
    let changed = false;
    for (const { row, check } of results) {
      checkedIds.add(row.accountId);
      if (check.error) {
        row.checkFailed = true;
        checkErrors += 1;
        errorClasses[check.statusClass] = (errorClasses[check.statusClass] || 0) + 1;
        pushNote(notes, `${row.name}'s workload could not be corroborated against Jira (${check.error}); the suggestion may be incomplete`);
        incomplete = true;
        corroborationFailed = true;
        continue;
      }
      verifiedIds.add(row.accountId);
      row.jiraCount = check.jiraCount;
      if (check.jiraCount > row.openCount) {
        // Jira found more open work than the graph reported — the
        // graph under-reported, the same shape Cassi proved live and
        // Ryan proved again on 8 Dec. Keep the HIGHER count (max),
        // never replace blindly: a lower Jira count must not lower
        // the graph count.
        row.openCount = check.jiraCount;
        row.corrected = true;
        row.jiraLowerBound = check.lowerBound;
        row.lowerBound = row.lowerBound || check.lowerBound;
        contradicted += 1;
        correctedCount += 1;
        pushNote(notes, `${row.name}: Teamwork Graph showed ${row.twgCount}; Jira shows ${check.lowerBound ? "at least " : ""}${check.jiraCount} open item${check.jiraCount === 1 ? "" : "s"}`);
        changed = true;
      }
    }
    if (!changed) break;
    // A count change re-sorts, which can promote a new uncorroborated
    // member into the displayed five — loop and check it.
  }

  // Recompute EVERYTHING from the final counts, in order (round 9 —
  // the r5.7 bug was a stale order surviving a late change, and a
  // count replacement is the same class of risk): re-sort, then
  // overLimit, then the suggestion, then the tie wording. A member
  // who jumps from 0 to 12 must leave underLimit BEFORE the
  // suggestion is chosen. Lines are rebuilt here too: a line built
  // from a pre-corroboration count would show the wrong number.
  rows.sort(byLoad);
  for (const r of rows) {
    if (!r.unreadable) r.overLimit = r.openCount > OVERLOAD_LIMIT;
    r.line = candidateLine(r);
  }

  // A contradicted member is readable with its real count — it is
  // not dropped any more (round 9). Only a workload the graph could
  // not read at all is unreadable.
  const readable = rows.filter((r) => !r.unreadable);
  const underLimit = readable.filter((r) => !r.overLimit);
  const candidates = rows.slice(0, 5);

  const incompleteClause = incomplete ? " (some signals could not be read)" : "";
  const lowest = readable.length > 0 ? readable[0] : null;
  const suggestion = underLimit.length > 0 ? underLimit[0] : null;
  // Ties: several members can share the lowest count — the pick is
  // deterministic (alphabetical, see the sort above), but the
  // suggestion line must say so instead of presenting an arbitrary
  // first pick as uniquely lowest. Ties count only among VERIFIED
  // counts (round 8): a count that was never corroborated must not
  // inflate the tie — Cassi proved a graph 0 can be false, and round
  // 9 proved the same for non-zero counts. When the suggestion's own
  // count was never verified (its check failed), there is no tie to
  // claim at all — the headline already discloses the verification
  // gap.
  const isVerifiedCount = (r) => verifiedIds.has(r.accountId);
  const tiedAtLowest = suggestion && isVerifiedCount(suggestion)
    ? underLimit.filter((r) => r.openCount === suggestion.openCount && isVerifiedCount(r)).length - 1
    : 0;
  const suggestionOut = suggestion ? {
    name: suggestion.name,
    accountId: suggestion.accountId,
    openCount: suggestion.openCount,
    lowerBound: suggestion.lowerBound,
    corrected: suggestion.corrected,
    jiraCount: suggestion.jiraCount,
    tiedAtLowest,
    link: suggestion.name,
    line: `${candidateLine(suggestion)} — lowest current load${tiedAtLowest > 0 ? ` (tied at ${suggestion.openCount} with ${tiedAtLowest} other${tiedAtLowest > 1 ? "s" : ""})` : ""}`,
  } : null;

  // No suggestion when nobody is under the limit — but the lowest count
  // is still listed (in `candidates`, marked overLimit) so the agent can
  // show the context instead of inventing another person. When the
  // under-limit set is empty AND some displayed count could not be
  // verified (a check failed), the honest headline is the verification
  // failure, not "nobody under the limit" — a failed check means a
  // member's graph count might be wrong, so the limit claim itself is
  // unverified.
  // Verification failures belong in the HEADLINE, not only in notes
  // (round 7): the agent drops notes. There is no bulk flag any more:
  // a failed bulk call now returns "no suggestion" before any candidate
  // is picked (round 8 — a headline warning did not stop a bot being
  // THE suggestion), so a suggestion can only ever name a verified
  // member. Corrections belong in the headline too (round 9): once the
  // wording is split, "Jira corrected N counts the graph
  // under-reported" is a feature — "ShipGuard caught the Teamwork
  // Graph under-reporting" — not a bug to hide in notes.
  const verifyFlags = [
    corroborationFailed ? "could not verify the workload against Jira" : null,
  ].filter(Boolean);
  const verifyClause = verifyFlags.length > 0 ? `; ${verifyFlags.join("; ")}` : "";
  const correctionClause = correctedCount > 0 ? `; Jira corrected ${correctedCount} count${correctedCount > 1 ? "s" : ""} the Teamwork Graph under-reported` : "";
  // A team was skipped as deterministically unusable (no eligible
  // members after the bot/inactive filter) — disclose it, so the
  // suggestion is not read as coming from the first team tried.
  const skippedClause = triedUnusable.length > 0 ? `; ${triedUnusable.join(", ")} had no eligible members` : "";
  // Team order by id is deterministic but meaningless to the user
  // (Team Atlas for a mobile issue is arbitrary, and the pick changed
  // between builds) — when more than one team was possible, say how to
  // choose one. The named-team case needs no hint: the user chose.
  const hintClause = teamsConsidered > 1 && teamSource !== "named" ? ` Say "from <team>" to choose a different team.` : "";
  const sourceLabel = {
    named: "the team you named",
    shared: "shared by the reporter and you",
    reporter: teamsConsidered > 1 ? `the reporter's team, 1 of ${teamsConsidered} teams` : "the reporter's team",
    asker: "your team; the reporter has no visible team",
  }[teamSource];
  const unverifiedCount = rows.filter((r) => r.checkFailed).length;
  const headline = suggestion
    ? `Suggested owner for ${key}: ${suggestion.name} — ${suggestion.lowerBound ? `at least ${suggestion.openCount}` : suggestion.openCount} open item${suggestion.openCount === 1 ? "" : "s"}, lowest current load on ${team.name} (${sourceLabel}; ${readable.length} members checked${skippedClause}${verifyClause}${correctionClause}). ${visibility}${incompleteClause}${hintClause}`
    : unverifiedCount > 0 && underLimit.length === 0
      ? `The lowest-load members on ${team.name} could not be verified against Jira, so no owner can be suggested. ${visibility}${incompleteClause}`
      : lowest
        ? `Nobody on ${team.name} is under the 10 open-item limit. Lowest current load is ${lowest.name} with ${lowest.lowerBound ? `at least ${lowest.openCount}` : lowest.openCount} open item${lowest.openCount === 1 ? "" : "s"} (over the limit), so no suggestion. ${visibility}${incompleteClause}`
        : `Every member's workload on ${team.name} could not be read, so no owner can be suggested. ${visibility}${incompleteClause}`;

  // No per-member names or account IDs in logs (PRIVACY.md: no personal
  // data retention) — counts and flags only, as in team-overload. The
  // corroboration counters are what the Ryan round cost: the log could
  // not say whether a 0 was contradicted or its check had failed, so
  // both are counted here, plus the HTTP status classes of the failed
  // checks (429 / 5xx / 4xx / network / invalid-id).
  log("suggest-owner", { ms: Date.now() - t0, key, team: team.name, suggested: Boolean(suggestion), candidates: candidates.length, failedReads, skippedTeams: triedUnusable.length, contradicted, checkErrors, errorClasses, notes: notes.length });
  return { ...base, headline, team: team.name, teamSource, teamsConsidered, suggestion: suggestionOut, candidates, incomplete, notes };
}
