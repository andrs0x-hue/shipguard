// ShipGuard: four Rovo actions (all GET, so Rovo automation rules can call
// them too). Each action answers one question the agent prompt routes to it:
//
//   - riskiestIssues:  "which issues are riskiest to ship?"
//   - blockingIssues:  "what's blocking release X / issue Y?"
//   - releaseVersion:  "what's blocking this release?" (a fix version)
//   - teamOverload:    "who is overloaded?"
//
// All reads run as the user asking (api.asUser()), so results are
// permission-filtered to what that person can already see. Actions never
// throw: they return { error } or { ..., notes[] } where notes flags any
// source that could not be read, so the agent says "may be incomplete"
// instead of inventing an empty answer.
//
// Scoring goes through one path only: normalizeJiraIssue() + enrichStaleDeps()
// (one batched JQL for the whole batch) + enrichAndScore() per issue. The
// /search/jql calls request full fields, so issues are never re-fetched one
// by one (no N+1), and assignee load is memoized once per distinct assignee
// in a shared cache Map.

import api, { route } from "@forge/api";
import { twgAll, Q, userAri } from "./twg.js";
import { normalizeJiraIssue, isDoneStatus } from "./scoring.js";
import { enrichAndScore, enrichStaleDeps } from "./enrich.js";

const log = (event, data) => console.log(JSON.stringify({ shipguard: event, ...data }));

// Rovo puts the person chatting in payload.context.accountId.
const askerOf = (payload) => payload?.context?.accountId || null;

// Full fields for a scored issue — one /search/jql page carries everything
// normalize + enrich need, so no per-issue GET follows.
const FULL_FIELDS = "summary,assignee,reporter,status,issuetype,priority,labels,description,created,updated,duedate,fixVersions,subtasks,issuelinks";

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
// Returns { items, open }.
async function assignedTo(accountId, notes, maxPages = 4) {
  const r = await twgAll("assignedWork", Q.assignedWork, { userId: userAri(accountId) }, "atlassianUserAssignedJiraWorkItems", maxPages);
  if (!r.ok) notes.push(`assigned work could not be read: ${r.error}`);
  else if (!r.complete) notes.push(`showing the first ${r.nodes.length} assigned work items; there are more`);
  const open = r.nodes.filter((n) => !isDoneStatus(n.status?.name, n.status?.statusCategory?.key));
  return { items: r.nodes, open };
}

// Fetch up to `limit` issues for a JQL string, full fields, paging with
// nextPageToken. Returns { issues, total, truncated, error }.
async function searchFull(jql, limit, notes) {
  const issues = [];
  let nextPageToken = null;
  let total = null;
  do {
    const page = Math.min(limit - issues.length, 25);
    const url = nextPageToken
      ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=${page}&fields=${FULL_FIELDS}&nextPageToken=${nextPageToken}`
      : route`/rest/api/3/search/jql?jql=${jql}&maxResults=${page}&fields=${FULL_FIELDS}`;
    const res = await api.asUser().requestJira(url);
    if (!res.ok) return { issues, total: total ?? issues.length, truncated: false, error: `Jira search failed (${res.status}). Check the JQL and that the app has read:jql:jira scope.` };
    const json = await res.json();
    total = json.total ?? total;
    issues.push(...(json.issues || []));
    nextPageToken = json.nextPageToken || null;
  } while (issues.length < limit && nextPageToken);
  return { issues, total: total ?? issues.length, truncated: issues.length < (total ?? issues.length), error: null };
}

// Score a batch of raw Jira issues: normalize, one batched stale-dependency
// read for the whole batch, then enrich + score each (assignee load memoized
// in the shared cache). Returns rows sorted riskiest first (score, then
// rawScore as tie-break).
async function scoreBatch(rawIssues, notes) {
  const normalized = rawIssues.map((r) => normalizeJiraIssue(r));
  await enrichStaleDeps(normalized, notes);
  const cache = new Map();
  const scored = [];
  for (const n of normalized) {
    const result = await enrichAndScore(n, { cache, notes });
    scored.push({ key: n.key, summary: n.summary, webUrl: n.webUrl, status: n.status, statusCategory: n.statusCategory, ...result });
  }
  scored.sort((a, b) => a.score - b.score || a.rawScore - b.rawScore);
  return scored;
}

const toRow = (r) => ({
  key: r.key,
  summary: r.summary,
  webUrl: r.webUrl,
  score: r.score,
  rawScore: r.rawScore,
  verdict: r.verdict,
  confidence: r.confidence,
  topReasons: r.reasons.slice(0, 3),
});

// Action 1: which issues are riskiest to ship?
// Inputs: projectKey (e.g. "SHIP") or jql (a full JQL string wins over
// projectKey). No project and no JQL is an error, not a default: defaulting
// to the asker's own items would hide the unowned items, which are exactly
// the riskiest ones.
export async function riskiestIssues(payload) {
  const t0 = Date.now();
  const notes = [];
  const maxResults = Math.min(Math.max(parseInt(payload?.maxResults, 10) || 10, 1), 25);

  const jql = String(payload?.jql || "").trim()
    || (payload?.projectKey ? `project = ${String(payload.projectKey).trim().toUpperCase()} AND statusCategory != Done ORDER BY priority DESC, updated ASC` : null);
  if (!jql) return { error: "Which project should I score? Give me a project key such as SHIP, or a JQL query." };

  const { issues, total, truncated, error } = await searchFull(jql, 25, notes);
  if (error) return { error };
  if (truncated) notes.push(`showing the first ${issues.length} of ${total} matching items`);

  const scored = await scoreBatch(issues, notes);
  const riskiest = scored.slice(0, maxResults).map(toRow);

  log("riskiest-issues", { ms: Date.now() - t0, searched: issues.length, scored: scored.length, notes: notes.length });
  return { riskiest, searchedCount: issues.length, notes };
}

// Action 2: what's blocking one issue?
// Reads the issue once (full fields), scores it, then scores each open
// blocker — the issue itself is never fetched twice.
export async function blockingIssues(payload) {
  const t0 = Date.now();
  const notes = [];
  const key = String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  if (!key) return { error: "Which work item? Give me a key such as SHIP-12." };

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=${FULL_FIELDS}`);
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
  const raw = await res.json();

  const self = normalizeJiraIssue(raw);
  await enrichStaleDeps([self], notes);
  const selfResult = await enrichAndScore(self, { notes });

  const blockers = [];
  for (const b of self.blockedBy) {
    if (b.key === key) continue;
    const bRes = await api.asUser().requestJira(route`/rest/api/3/issue/${b.key}?fields=${FULL_FIELDS}`);
    if (!bRes.ok) {
      notes.push(`blocker ${b.key} could not be read (${bRes.status})`);
      blockers.push({ key: b.key, summary: null, webUrl: null, score: null, rawScore: null, verdict: null, confidence: null, topReasons: [] });
      continue;
    }
    const bNorm = normalizeJiraIssue(await bRes.json());
    await enrichStaleDeps([bNorm], notes);
    const bResult = await enrichAndScore(bNorm, { notes });
    blockers.push({ key: b.key, summary: bNorm.summary, webUrl: bNorm.webUrl, ...bResult, topReasons: bResult.reasons.slice(0, 3) });
  }
  blockers.sort((a, b) => (a.score ?? 100) - (b.score ?? 100));

  log("blocking-issues", { ms: Date.now() - t0, key, blockers: blockers.length, notes: notes.length });
  return {
    key,
    summary: self.summary,
    status: self.status,
    webUrl: self.webUrl,
    score: selfResult.score,
    rawScore: selfResult.rawScore,
    verdict: selfResult.verdict,
    confidence: selfResult.confidence,
    topReasons: selfResult.reasons.slice(0, 3),
    blockers,
    notes,
  };
}

// Action 3: what's blocking this release (a fix version)?
// Weakest-link rule: a release is as ready as its worst OPEN item — one
// open NO-GO item makes the release NO-GO, however many items are Done.
// Done items count as GO (they score 100 by definition).
export async function releaseVersion(payload) {
  const t0 = Date.now();
  const notes = [];
  const version = String(payload?.version || "").trim().replace(/"/g, "");
  if (!version) return { error: "Which release version? Give me a fix version name such as v2.4." };

  const jql = `fixVersion = "${version}" ORDER BY priority DESC, updated ASC`;
  const { issues, total, truncated, error } = await searchFull(jql, 100, notes);
  if (error) return { error };
  if (issues.length === 0) return { error: `No work items found with fix version "${version}". Check the version name.` };
  if (truncated) notes.push(`showing the first ${issues.length} of ${total} items in ${version}`);

  const scored = await scoreBatch(issues, notes);
  const isDoneRow = (r) => isDoneStatus(r.status, r.statusCategory);
  const done = scored.filter(isDoneRow).length;
  const open = scored.filter((r) => !isDoneRow(r));
  const goCount = scored.filter((r) => r.verdict === "GO").length;
  const cautionCount = scored.filter((r) => r.verdict === "CAUTION").length;
  const nogoCount = scored.filter((r) => r.verdict === "NO-GO").length;
  // Weakest link over OPEN items only: Done items never drag a release down.
  const worstOpen = open.length > 0 ? open[0] : null;
  const verdict = !worstOpen ? "GO" : worstOpen.verdict;
  const worst5 = open.slice(0, 5).map(toRow);

  log("release-version", { ms: Date.now() - t0, version, total: issues.length, verdict, notes: notes.length });
  return {
    release: version,
    total: issues.length,
    done,
    open: open.length,
    goCount,
    cautionCount,
    nogoCount,
    verdict,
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
// ship verdict, and the agent must not lead with one.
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
  for (const m of membersRes.nodes) {
    const { open } = await assignedTo(m.accountId, notes, 2);
    const name = m.name || (await personName(m.accountId));
    rows.push({
      name,
      openCount: open.length,
      overloaded: open.length > 10,
      severelyOverloaded: open.length > 20,
      openItems: open.slice(0, 5).map((w) => ({ key: w.key, summary: w.summary, status: w.status?.name || null, webUrl: w.webUrl })),
    });
  }
  rows.sort((a, b) => b.openCount - a.openCount);

  log("team-overload", { ms: Date.now() - t0, team: team.name, members: rows.length, notes: notes.length });
  return { team: team.name, members: rows, notes };
}
