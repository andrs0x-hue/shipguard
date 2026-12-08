// ShipGuard enrichment — the one place that turns a normalized issue into a
// scored issue. Both the panel resolver and the Rovo actions call
// enrichAndScore(); the rules for *what* counts as a signal live in
// scoring.js, this module only *fetches* the facts.
//
// Enrichment steps (all best-effort, never throw — a failed source leaves
// the field undefined, which scoring.js treats as "unknown", and adds a
// note so the agent says "may be incomplete" instead of inventing an
// answer):
//   1. Test plan: regex over the description text (shared TEST_PLAN_RE).
//   2. Stale dependencies: one batched `key in (...)` JQL over every open
//      blocker key, reading each blocker's updated date. A blocker unmoved
//      14+ days is stale. enrichStaleDeps() takes a whole batch so callers
//      that score many issues make exactly one such call.
//   3. Confluence link (Epics only): GET /issue/{key}/remotelink, a link
//      counts when application.type is com.atlassian.confluence (or the
//      application name is "Confluence").
//   4. Assignee load: Teamwork Graph assigned-work count, memoized once per
//      distinct assignee in the caller's cache Map, so a batch of issues
//      sharing one assignee reads the graph once.
//   5. Epic child progress: one `parent = KEY` JQL over the Epic's child
//      stories, so the SUBTASKS signal measures real Epic progress instead
//      of always reading "No sub-tasks".

import api, { route } from "@forge/api";
import { twgAll, Q, userAri, assignedWorkOpen } from "./twg.js";
import { scoreIssue, normalizeJiraIssue, hasTestPlan, isDoneStatus } from "./scoring.js";
import { resolveWebUrl } from "./site.js";

const log = (event, data) => console.log(JSON.stringify({ shipguard: event, ...data }));

// Push a user-facing note only if the same text is not already there.
// Notes are shared across a whole action invocation (one array flows
// through scoreBatch, scoreRaw and the action itself), and several paths
// push the same constant — the live 19.6s suggest-owner call emitted 9
// notes for 5 identical failed reads. Identical strings carry no extra
// information, so duplicates are dropped at the push site, in this module
// and in actions.js (which imports this helper).
export function pushNote(notes, text) {
  if (!notes.includes(text)) notes.push(text);
}

const STALE_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// The user-facing note for a failed assignee read: short and honest, never
// the raw error string (the raw error stays in the assignee-read-failed
// log line, where a debugging round can read it). The failure itself is
// never hidden — the note stays, and the row is flagged incomplete (see
// enrichAndScore).
const ASSIGNEE_READ_FAILED_NOTE = 'assignee workload could not be read (service temporarily unavailable)';

// Internal loader behind assigneeOpenCount(): one memoized graph read per
// assignee, resolving to { count, failed }. `failed` is true only when the
// read itself failed after retries — a lower-bound count (paging stopped
// early, band undecided) is unknown, not failed, and resolves count null
// with failed false. The cache holds the promise, not the value, so
// concurrent callers share one in-flight read (round 4).
async function loadAssigneeOpenCount(accountId, cache, notes) {
  if (cache.has(accountId)) return cache.get(accountId);
  // Cache the PROMISE, not the value: scoreBatch runs 5 workers, and
  // caching after the read would fire one graph read per worker for the
  // same assignee (round 4 simulated 6 reads for 2 assignees). Every
  // concurrent caller awaits the same in-flight read, so the notes below
  // are also pushed exactly once.
  const p = (async () => {
    const r = await assignedWorkOpen(accountId, { maxPages: 4, stopAbove: 20 });
    if (r.error) {
      // Loud, not just a note: a failed assignee read leaves the workload
      // unknown, so the scan scores the item HIGHER than a quiet single
      // call would — a TWG rate-limit during a scan is exactly how two
      // runs of the same issue disagree. The log line (no accountId, per
      // PRIVACY.md) is what a later debugging round reads to tell a
      // failed read from a genuinely unloaded assignee.
      log("assignee-read-failed", { error: r.error });
      pushNote(notes, ASSIGNEE_READ_FAILED_NOTE);
      return { count: null, failed: true };
    }
    if (!r.lowerBound || r.count > 20) return { count: r.count, failed: false };
    // Paging stopped early with more pages left: the true count is at least
    // this, but the band is not decided — report unknown, not a guess.
    pushNote(notes, `assignee workload for ${accountId} may be incomplete (at least ${r.count} open items); treating as unknown`);
    return { count: null, failed: false };
  })();
  cache.set(accountId, p);
  return p;
}

// Open items assigned to one person, via the Teamwork Graph. `cache` maps
// accountId -> the loader promise (see above) and is shared across a whole
// action invocation, so the graph is read once per distinct assignee, not
// once per issue. A lower-bound count is only used when it already decides
// the band (above 20 is severely overloaded whatever the true total is);
// anything else that may be understated is returned as null ("unknown"),
// never as a precise-looking number.
export async function assigneeOpenCount(accountId, cache, notes) {
  const { count } = await loadAssigneeOpenCount(accountId, cache, notes);
  return count;
}

// One batched JQL read of every open blocker key across `issues`, setting
// staleDependencies on each: [stale keys], [] (blockers exist, all moved
// recently), or left undefined when the read fails or an issue has no
// blockers. Call once per batch, before scoring. The read pages with
// nextPageToken until every key is answered — a blocker the search never
// returns is UNKNOWN (staleDependencies stays undefined), never fresh:
// it may be invisible to the asker or cut off by paging, and reading it as
// "moved recently" would be a fail-open.
export async function enrichStaleDeps(issues, notes) {
  const stale = new Map();
  for (const issue of issues) {
    const open = (Array.isArray(issue.blockedBy) ? issue.blockedBy : []).filter((b) => b?.key && b?.open !== false);
    for (const b of open) stale.set(b.key, false);
  }
  if (stale.size === 0) return;
  const keys = [...stale.keys()];
  const now = Date.now();
  const returned = new Set();
  try {
    const jql = `key in (${keys.join(",")})`;
    let nextPageToken = null;
    do {
      const url = nextPageToken
        ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=updated&nextPageToken=${nextPageToken}`
        : route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=updated`;
      const res = await api.asUser().requestJira(url);
      if (!res.ok) {
        pushNote(notes, `blocker freshness could not be read (${res.status})`);
        return;
      }
      const json = await res.json();
      for (const row of json.issues || []) {
        returned.add(row.key);
        const ageDays = (now - new Date(row.fields?.updated).getTime()) / MS_PER_DAY;
        if (Number.isFinite(ageDays) && ageDays >= STALE_DAYS) stale.set(row.key, true);
      }
      nextPageToken = json.nextPageToken || null;
    } while (nextPageToken);
  } catch (e) {
    pushNote(notes, "blocker freshness could not be read");
    return;
  }
  for (const issue of issues) {
    const open = (Array.isArray(issue.blockedBy) ? issue.blockedBy : []).filter((b) => b?.key && b?.open !== false);
    if (open.length === 0) continue;
    if (open.some((b) => !returned.has(b.key))) continue; // unknown, never fresh
    issue.staleDependencies = open.filter((b) => stale.get(b.key)).map((b) => b.key);
  }
}

// Does this Epic have a linked Confluence decision/design doc? Reads the
// issue's remote links; a link counts when its application is Confluence.
async function hasConfluenceLink(key, notes) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}/remotelink`);
    if (!res.ok) {
      pushNote(notes, `Confluence links for ${key} could not be read (${res.status})`);
      return undefined;
    }
    const links = await res.json();
    return (Array.isArray(links) ? links : []).some(
      (l) => /confluence/i.test(l?.application?.type || "") || l?.application?.name === "Confluence"
    );
  } catch (e) {
    pushNote(notes, `Confluence links for ${key} could not be read`);
    return undefined;
  }
}

// Child progress for an Epic: Jira Epics carry no sub-tasks field, so the
// SUBTASKS signal would always read "No sub-tasks". One `parent = KEY`
// JQL returns the Epic's child stories; their done/open split is the
// Epic's real progress. Returns { total, done } or null when the read fails
// (the caller then leaves the normalized subtasks as they are).
async function epicChildCounts(key, notes) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${`parent = ${key}`}&maxResults=100&fields=status`);
    if (!res.ok) {
      pushNote(notes, `child stories for Epic ${key} could not be read (${res.status})`);
      return null;
    }
    const rows = (await res.json()).issues || [];
    return {
      total: rows.length,
      done: rows.filter((r) => isDoneStatus(r?.fields?.status?.name, r?.fields?.status?.statusCategory?.key)).length,
    };
  } catch (e) {
    pushNote(notes, `child stories for Epic ${key} could not be read`);
    return null;
  }
}

// Score one normalized issue end to end: enrich (test plan, assignee load,
// Confluence link for Epics) then score. Assumes enrichStaleDeps() already
// ran for this issue's batch — if it did not, stale dependencies stay
// unknown rather than guessed. Never throws.
export async function enrichAndScore(normalized, { cache = new Map(), notes = [], now = new Date() } = {}) {
  // Only judge the test plan when there is text to judge from. The old
  // code ran TEST_PLAN_RE.test('') on a missing description and wrote
  // testPlan = false, collapsing "unknown" into "no test plan" — which
  // made scoring.js's deliberate description === undefined → unknown
  // branch unreachable and the label check in hasTestPlan() dead. With
  // no description and no labels, testPlan stays undefined (unknown,
  // never a penalty); with text, hasTestPlan() judges it (description
  // regex or labels).
  if (normalized.description !== undefined || normalized.labels?.length) {
    normalized.testPlan = hasTestPlan(normalized);
  }

  if (normalized.assignee?.accountId) {
    const { count, failed } = await loadAssigneeOpenCount(normalized.assignee.accountId, cache, notes);
    if (typeof count === "number") normalized.assigneeOpenCount = count;
    // A failed assignee read leaves the workload unknown, so the score can
    // only go UP (a genuinely overloaded assignee would deduct points) —
    // the row is flagged incomplete, so callers can disclose that a GO is
    // unverified instead of presenting it as a clean bill of health. The
    // verdict is NOT capped: the point is disclosure, not a different
    // verdict. Unowned items have no assignee read, so they are never
    // flagged by this.
    if (failed) normalized.assigneeReadFailed = true;
  }

  if (String(normalized.issueType || "").toLowerCase() === "epic" && normalized.key) {
    const linked = await hasConfluenceLink(normalized.key, notes);
    if (linked !== undefined) normalized.linkedConfluence = linked;
    const children = await epicChildCounts(normalized.key, notes);
    if (children) normalized.subtasks = children;
  }

  return scoreIssue(normalized, now);
}

// Score one issue end to end from its raw Jira JSON — the ONE sequence
// every caller uses, so the panel, the badge and the Rovo actions can
// never diverge again (round 5: the normalize → resolveWebUrl →
// enrichStaleDeps → enrichAndScore sequence was hand-copied in four
// places). Steps: normalize, resolve webUrl from the site base URL,
// enrich stale dependencies, then enrich + score.
//
// `raw` is either a raw Jira issue (it has .fields) or an already-
// normalized issue (scoreBatch's path: the batch stale read already ran
// over the normalized objects, and webUrl is resolved inside the pool
// workers). `staleBatch: true` means the caller already ran
// enrichStaleDeps() for this issue — scoreRaw must NOT run it again for
// a batch of one, or the one batched JQL read becomes one per issue.
// `rawSelf` is the payload `self` link for the site probe log, used only
// when `raw` is already normalized (raw issues carry their own self).
// Returns the scored row callers display: identity fields plus the full
// scoreIssue() result (score, rawScore, verdict, reasons, details,
// confidence) and blockedBy for the blocking-issues action.
export async function scoreRaw(raw, { cache = new Map(), notes = [], staleBatch = false, rawSelf = undefined } = {}) {
  const normalized = raw?.fields ? normalizeJiraIssue(raw) : raw;
  await resolveWebUrl(normalized, raw?.fields ? raw.self : rawSelf);
  if (!staleBatch) await enrichStaleDeps([normalized], notes);
  const result = await enrichAndScore(normalized, { cache, notes });
  return {
    key: normalized.key,
    summary: normalized.summary,
    webUrl: normalized.webUrl,
    status: normalized.status,
    statusCategory: normalized.statusCategory,
    resolution: normalized.resolution,
    blockedBy: normalized.blockedBy,
    // True when an owned item's assignee read failed after retries: the
    // workload signal is unknown, so a GO on this row is unverified.
    // Callers (releaseVersion headline) disclose it; the verdict stands.
    incomplete: Boolean(normalized.assigneeReadFailed),
    ...result,
  };
}
