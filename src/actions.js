// ShipGuard: three Rovo actions (all GET, so Rovo automation rules can call
// them too). Each action answers one question the agent prompt routes to it:
//
//   - riskiestIssues:  "which issues are riskiest to ship?"
//   - blockingIssues:  "what's blocking release X / issue Y?"
//   - teamOverload:    "who is overloaded?"
//
// All reads run as the user asking (api.asUser()), so results are
// permission-filtered to what that person can already see. Actions never
// throw: they return { error } or { ..., notes[] } where notes flags any
// source that could not be read, so the agent says "may be incomplete"
// instead of inventing an empty answer.

import api, { route } from "@forge/api";
import { twgAll, Q, userAri } from "./twg.js";
import { scoreIssue, normalizeJiraIssue } from "./scoring.js";

const log = (event, data) => console.log(JSON.stringify({ shipguard: event, ...data }));

// Rovo puts the person chatting in payload.context.accountId.
const askerOf = (payload) => payload?.context?.accountId || null;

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
// permission-filtered). Returns { items, notes }.
async function assignedTo(accountId, notes, maxPages = 4) {
  const r = await twgAll("assignedWork", Q.assignedWork, { userId: userAri(accountId) }, "atlassianUserAssignedJiraWorkItems", maxPages);
  if (!r.ok) notes.push(`assigned work could not be read: ${r.error}`);
  else if (!r.complete) notes.push(`showing the first ${r.nodes.length} assigned work items; there are more`);
  const open = r.nodes.filter((n) => n.status?.name && !/^(done|closed|resolved)$/i.test(n.status.name));
  return { items: r.nodes, open };
}

// Score one issue end to end: Jira REST for fields, TWG for the assignee's
// open-item count (overload signal). Never throws — returns { score } or
// { score, error } with the failure noted.
async function scoreOneIssue(key, notes) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${key}?fields=summary,assignee,reporter,status,issuetype,priority,labels,description,created,updated,duedate,fixVersions,subtasks,issuelinks`);
  if (!res.ok) return { key, score: null, error: `could not read ${key} (${res.status})` };
  const normalized = normalizeJiraIssue(await res.json());

  // Enrich the overload signal from the graph (best effort).
  if (normalized.assignee?.accountId) {
    try {
      const { open } = await assignedTo(normalized.assignee.accountId, notes, 1);
      normalized.assigneeOpenCount = open.length;
    } catch (e) {
      notes.push(`workload for ${normalized.assignee.displayName} could not be read`);
    }
  }

  // Enrich the test-plan signal from the description text.
  normalized.testPlan = /test plan|how to test|testing notes/i.test(`${normalized.description || ""}`);
  return { key, summary: normalized.summary, ...scoreIssue(normalized) };
}

// Action 1: which issues are riskiest to ship?
// Optional inputs: projectKey (e.g. "SHIP"), jql (a full JQL string wins over
// projectKey). Defaults to the asker's open items, highest priority first.
export async function riskiestIssues(payload) {
  const t0 = Date.now();
  const notes = [];
  const maxResults = Math.min(Math.max(parseInt(payload?.maxResults, 10) || 10, 1), 25);

  const jql = String(payload?.jql || "").trim()
    || (payload?.projectKey ? `project = ${String(payload.projectKey).trim().toUpperCase()} AND statusCategory != Done ORDER BY priority DESC, updated ASC` : null)
    || `assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, updated ASC`;

  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=25&fields=key`);
  if (!res.ok) return { error: `Jira search failed (${res.status}). Check the JQL and that the app has read:jql:jira scope.` };
  const keys = ((await res.json()).issues || []).map((i) => i.key);

  const scored = [];
  for (const key of keys) {
    const row = await scoreOneIssue(key, notes);
    if (row.score !== null) scored.push(row);
    else notes.push(row.error);
  }
  scored.sort((a, b) => a.score - b.score);
  const riskiest = scored.slice(0, maxResults).map((r) => ({
    key: r.key,
    summary: r.summary,
    score: r.score,
    verdict: r.verdict,
    topReasons: r.reasons.slice(0, 3),
  }));

  log("riskiest-issues", { ms: Date.now() - t0, searched: keys.length, scored: scored.length, notes: notes.length });
  return { riskiest, searchedCount: keys.length, notes };
}

// Action 2: what's blocking one issue (or a release, via its Epic / version)?
// Reads the issue's "is blocked by" links and scores each blocker.
export async function blockingIssues(payload) {
  const t0 = Date.now();
  const notes = [];
  const key = String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  if (!key) return { error: "Which work item? Give me a key such as SHIP-12." };

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=summary,status,issuelinks`);
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
  const issue = await res.json();
  const links = Array.isArray(issue.fields?.issuelinks) ? issue.fields.issuelinks : [];
  const blockerKeys = links
    .filter((l) => l?.type?.name?.toLowerCase() === "blocks" && l.inwardIssue)
    .map((l) => l.inwardIssue.key)
    .filter(Boolean);

  const self = await scoreOneIssue(key, notes);
  const blockers = [];
  for (const bKey of blockerKeys) {
    const row = await scoreOneIssue(bKey, notes);
    blockers.push({
      key: bKey,
      summary: row.summary || null,
      score: row.score,
      verdict: row.verdict || null,
      topReasons: (row.reasons || []).slice(0, 3),
    });
  }

  log("blocking-issues", { ms: Date.now() - t0, key, blockers: blockers.length, notes: notes.length });
  return {
    key,
    summary: issue.fields?.summary || null,
    status: issue.fields?.status?.name || null,
    score: self.score,
    verdict: self.verdict,
    blockers,
    notes,
  };
}

// Action 3: who is overloaded?
// Optional input: team (name or part of it). Defaults to the asker's first
// team. Counts open items per member from the Teamwork Graph; >10 open is
// overloaded, >20 is severely overloaded (same bands as the scoring engine).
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
