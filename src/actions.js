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
import { enrichStaleDeps, scoreRaw } from "./enrich.js";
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
async function assignedTo(accountId, notes, maxPages = 4) {
  const r = await assignedWorkOpen(accountId, { maxPages, stopAbove: 20 });
  // User-facing note, never the raw error string (same rule as the
  // assignee-workload note in enrich.js).
  if (r.error) notes.push('assigned work could not be read (service temporarily unavailable)');
  else if (r.lowerBound) notes.push(`open-item count is a lower bound (at least ${r.count}); there may be more`);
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
  if (partial) notes.push(`scored ${rows.length} of ${normalized.length} items before the time budget ran out; results are partial`);
  // Loud failure: a row without webUrl renders as a bare key, which Rovo
  // shows as an "Unsupported content" pill — never ship that silently.
  const missingUrl = rows.filter((r) => !r.webUrl).length;
  if (missingUrl > 0) notes.push(`${missingUrl} of ${rows.length} rows have no webUrl; links may not render`);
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
      notes.push(`unowned-item prefilter could not be read: ${unowned.error}`);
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
    notes.push(`at least ${mainCount} match by priority; scored ${scored.length} (${mainCount} by priority plus ${unownedIncluded} unowned)${unownedTruncated ? "; unowned items were cut off at 25, more may exist" : ""}`);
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
  if (!selfRow.webUrl) notes.push(`${key} has no webUrl; its link may not render`);

  const openKeys = (Array.isArray(selfRow.blockedBy) ? selfRow.blockedBy : [])
    .filter((b) => b?.key && b?.open !== false && b.key.toUpperCase() !== key)
    .map((b) => b.key);
  let blockers = [];
  if (openKeys.length > 0) {
    const found = await searchFull(`key in (${openKeys.join(",")})`, openKeys.length, notes);
    if (found.error) {
      notes.push(`blockers could not be read: ${found.error}`);
    } else {
      const { rows } = await scoreBatch(found.issues, notes, { deadline });
      blockers = rows.map(toRow);
      const seen = new Set(rows.map((r) => r.key));
      for (const k of openKeys) {
        if (!seen.has(k)) notes.push(`blocker ${k} could not be read or is not visible to you`);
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
  if (truncated) notes.push(`at least ${issues.length} items are in ${version}; only the first ${issues.length} were scored`);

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

  // Find the team: the asker's teams, filtered by name when one was given.
  const teamsRes = await twgAll("userTeams", Q.userTeams, { userId: userAri(askerId) }, "atlassianUserInTeams");
  if (!teamsRes.ok) return { error: `teams could not be read: ${teamsRes.error}` };
  let teams = teamsRes.nodes.map((t) => ({ id: t.id, name: t.displayName }));
  if (asked) teams = teams.filter((t) => t.name.toLowerCase().includes(asked.toLowerCase()));
  if (teams.length === 0) return { error: asked ? `No team matching "${asked}" found among your teams.` : "You do not belong to any Atlassian team I can see." };
  const team = teams[0];

  const membersRes = await twgAll("teamMembers", Q.teamMembers, { teamAri: team.id }, "atlassianTeamMembers");
  if (!membersRes.ok) return { error: `members of ${team.name} could not be read: ${membersRes.error}` };
  if (!membersRes.complete) notes.push("member list may be incomplete");

  const rows = [];
  let failedReads = 0;
  for (const m of membersRes.nodes) {
    const { count, open, lowerBound, error } = await assignedTo(m.accountId, notes, 4);
    const name = m.name || (await personName(m.accountId));
    if (error) {
      // A failed read is NOT zero open items — that is the empty-plus-
      // errors trap. The member is listed with openCount null and
      // unreadable, and the headline says how many could not be read.
      failedReads += 1;
      rows.push({
        name,
        openCount: null,
        overloaded: false,
        severelyOverloaded: false,
        lowerBound: false,
        unreadable: true,
        openItems: [],
      });
      continue;
    }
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

// The asker's or reporter's first visible team, via the same
// team-membership path teamOverload uses. Returns { team, count, error }
// and never touches notes — the caller decides whether a failed read is
// worth a note (a reporter read that fails while the asker fallback
// succeeds is one note, not a headline).
//
// An empty result is RETRIED, not believed at once: the Teamwork Graph
// can answer a rate-limited call with zero rows and no error (see
// twg.js), which reads exactly like "this person has no teams" — and
// live, suggest-owner once answered "could not find a team" for a user
// team-overload finds teams for, four times in a row, while the old code
// logged nothing on that path so the run could not say whether the
// reporter id, the asker id, or the graph call was at fault. So an empty
// first page is treated as "could not read" and retried twice before the
// function concludes the user has no visible teams. A user with
// genuinely no teams costs two extra fast calls; a rate-limited user
// gets their teams. A failed call (ok:false) is NOT retried here —
// twg() already retries transient errors internally, and a hard error
// is reported as an error, never silently re-read as empty.
async function teamFor(accountId) {
  for (let attempt = 0; ; attempt++) {
    const res = await twgAll("userTeams", Q.userTeams, { userId: userAri(accountId) }, "atlassianUserInTeams");
    if (!res.ok) return { team: null, count: -1, error: res.error };
    const teams = res.nodes.map((t) => ({ id: t.id, name: t.displayName }));
    if (teams.length > 0) return { team: teams[0], count: teams.length, error: null };
    if (attempt >= 2) return { team: null, count: 0, error: null };
    await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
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

  // The reporter's team grounds the suggestion: the new owner should sit
  // with the people who filed and work on this item. When the reporter
  // has no visible team, fall back to the asker's teams (same path
  // teamOverload uses) — the asker is usually on the same team.
  //
  // Diagnostic note (Dec 8): this block once answered "could not find a
  // team" for a user team-overload finds teams for, and logged nothing on
  // that path — so the run could not say whether the reporter id, the
  // asker id, or the graph call was at fault. The suggest-team line below
  // records booleans and counts only (no accountIds or names, per
  // PRIVACY.md): reporterHasId / askerHasId / sameId say which ids the
  // lookups ran with, reporterTeams / askerTeams say what each lookup
  // found (-1 = the call errored), and the *Err fields carry the error.
  // The no-team return below also logs a suggest-owner outcome line, so
  // a failed suggestion is visible in forge logs like a successful one.
  const reporter = issue.reporter;
  const reporterId = reporter?.accountId || null;
  let team = null;
  let reporterCount = -1;
  let reporterErr = null;
  if (reporterId) {
    const r = await teamFor(reporterId);
    team = r.team;
    reporterCount = r.error ? -1 : r.count;
    reporterErr = r.error;
  }
  let askerId = null;
  let askerCount = -1;
  let askerErr = null;
  let askerFromContext = true;
  if (!team) {
    ({ accountId: askerId, fromContext: askerFromContext } = await askerIdForSuggest(payload));
    if (askerId) {
      const a = await teamFor(askerId);
      team = a.team;
      askerCount = a.error ? -1 : a.count;
      askerErr = a.error;
      if (team && reporterErr) notes.push(`reporter's teams could not be read (${reporterErr}); used your teams instead`);
    }
  }
  log("suggest-team", {
    key,
    reporterHasId: Boolean(reporterId),
    askerHasId: Boolean(askerId),
    askerFromContext,
    sameId: Boolean(reporterId) && reporterId === askerId,
    reporterTeams: reporterCount,
    reporterErr,
    askerTeams: askerCount,
    askerErr,
  });
  if (!team) {
    log("suggest-owner", { ms: Date.now() - t0, key, team: null, suggested: false, candidates: 0, failedReads: 0, notes: notes.length });
    return { ...base, headline: `Could not find a team for ${reporter?.displayName || key} to suggest an owner from. ${visibility}`, team: null, suggestion: null, candidates: [], notes };
  }

  const membersRes = await twgAll("teamMembers", Q.teamMembers, { teamAri: team.id }, "atlassianTeamMembers");
  if (!membersRes.ok) {
    log("suggest-owner", { ms: Date.now() - t0, key, team: team.name, suggested: false, candidates: 0, failedReads: 0, notes: notes.length });
    return { ...base, headline: `Members of ${team.name} could not be read. ${visibility}`, team: team.name, suggestion: null, candidates: [], notes };
  }
  if (!membersRes.complete) notes.push("member list may be incomplete");

  // One count per member, from the same assignedWorkOpen() the overload
  // path uses (promise-memoized, statusCategory-based, early-exit above
  // 20). A failed read is NOT zero — the member is unreadable and the
  // response is flagged incomplete. A lower-bound count is a minimum,
  // not an exact number: it still ranks, but the candidate row says
  // "at least N".
  const rows = [];
  let failedReads = 0;
  for (const m of membersRes.nodes) {
    const { count, lowerBound, error } = await assignedTo(m.accountId, notes, 4);
    const name = m.name || (await personName(m.accountId));
    // A person has no link in the Teamwork Graph node (unlike a work
    // item, which carries webUrl), so the line uses the plain name —
    // never an invented profile URL.
    if (error) {
      failedReads += 1;
      rows.push({ name, accountId: m.accountId, openCount: null, lowerBound: false, unreadable: true, overLimit: false, link: name, line: `${name} — workload could not be read` });
      continue;
    }
    rows.push({
      name,
      accountId: m.accountId,
      openCount: count,
      lowerBound,
      unreadable: false,
      overLimit: count > OVERLOAD_LIMIT,
      link: name,
      line: `${name} — ${lowerBound ? `at least ${count}` : count} open items${count > OVERLOAD_LIMIT ? " (over the 10-item limit)" : ""}`,
    });
  }
  // Readable members first, lightest load first; ties break by name,
  // then accountId, so the same data always suggests the same person.
  // Unreadable members sort last (null counts as -1), never as zero-load.
  rows.sort((a, b) => (a.openCount ?? -1) - (b.openCount ?? -1) || String(a.name).localeCompare(String(b.name)) || String(a.accountId).localeCompare(String(b.accountId)));
  const readable = rows.filter((r) => !r.unreadable);
  const underLimit = readable.filter((r) => !r.overLimit);
  const candidates = rows.slice(0, 5);

  const incompleteClause = failedReads > 0 ? " (some signals could not be read)" : "";
  const lowest = readable.length > 0 ? readable[0] : null;
  const suggestion = underLimit.length > 0 ? underLimit[0] : null;
  const suggestionOut = suggestion ? {
    name: suggestion.name,
    accountId: suggestion.accountId,
    openCount: suggestion.openCount,
    lowerBound: suggestion.lowerBound,
    link: suggestion.name,
    line: `${suggestion.name} — ${suggestion.lowerBound ? `at least ${suggestion.openCount}` : suggestion.openCount} open items — lowest current load`,
  } : null;

  // No suggestion when nobody is under the limit — but the lowest count
  // is still listed (in `candidates`, marked overLimit) so the agent can
  // show the context instead of inventing another person.
  const headline = suggestion
    ? `Suggested owner for ${key}: ${suggestion.name} — ${suggestion.lowerBound ? `at least ${suggestion.openCount}` : suggestion.openCount} open items, lowest current load on ${team.name} (${readable.length} members checked). ${visibility}${incompleteClause}`
    : lowest
      ? `Nobody on ${team.name} is under the 10 open-item limit. Lowest current load is ${lowest.name} with ${lowest.lowerBound ? `at least ${lowest.openCount}` : lowest.openCount} open items (over the limit), so no suggestion. ${visibility}${incompleteClause}`
      : `Every member's workload on ${team.name} could not be read, so no owner can be suggested. ${visibility}${incompleteClause}`;

  // No per-member names or account IDs in logs (PRIVACY.md: no personal
  // data retention) — counts and flags only, as in team-overload.
  log("suggest-owner", { ms: Date.now() - t0, key, team: team.name, suggested: Boolean(suggestion), candidates: candidates.length, failedReads, notes: notes.length });
  return { ...base, headline, team: team.name, suggestion: suggestionOut, candidates, incomplete: failedReads > 0 || Boolean(selfRow.incomplete), notes };
}
