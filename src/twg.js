// Teamwork Graph (TWG) client for Forge backend functions.
//
// Adapted from the Codegeist 2026 tutorial "build a Rovo agent on the
// Atlassian Teamwork Graph API in Forge" (dev.to, Mihai Lean-Zero):
// https://dev.to/mihai_leanzero/atlassian-teamwork-graph-api-forge-rovo-agent-3mcc
//
// Things that cost real time to learn (measured on a live site, Oct 2026):
// - Every operation needs a name shaped `[company]_[operation]` (company >= 3
//   chars, operation >= 4). Without it the API answers HTTP 200 with a
//   DataFetchingException, not a 4xx.
// - Raw cypherQuery is refused for apps. Use curated queries (typed root
//   fields) or persisted queries.
// - Curated connections return at most 25 rows per page. Page with `after`.
// - A rate-limited call can come back with zero rows. Treat "empty plus
//   errors" as "could not read", never as "nothing there", and retry
//   transient errors with backoff.
// - @forge/api exposes requestTeamworkGraph on asUser() only. asUser()
//   answers with what the person chatting can see. Calling the Teamwork
//   Graph API as the app is undocumented and untested, so this uses asUser().

import api from "@forge/api";
import { isDoneStatus } from "./scoring.js";

const OP_PREFIX = "shipguard_";

export const PAGE_SIZE = 25;

// Transient errors are retried (up to 3 times, with backoff). The list
// must cover the API's own wording, not just HTTP codes: the live error
// "DataFetchingException: Permission checks are temporarily unavailable.
// Please retry after a short delay." matches none of the codes, so it
// never retried before this regex grew the two phrases.
const TRANSIENT = /RATE_LIMIT|THROTTL|429|502|503|504|temporarily unavailable|retry after/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const userAri = (accountId) => `ari:cloud:identity::user/${accountId}`;

export const workItemAri = (cloudId, issueId) => `ari:cloud:jira:${cloudId}:issue/${issueId}`;

// One GraphQL call as the user, with up to 3 retries on transient errors.
// Answers { ok, data, error, ms } and never throws. `opts.deadline` is
// an epoch-ms budget (round 7): past it, a transient failure is reported
// instead of retried — the first attempt always runs, only retries are
// skipped, so a degraded answer now beats a perfect answer after the
// agent gave up (the live 19.6s suggest-owner call was five sequential
// candidate reads at 2-4s of retries each).
export async function twg(opName, query, variables, opts = {}) {
  const operationName = `${OP_PREFIX}${opName}`;
  const text = query.replace("query OP", `query ${operationName}`);
  const t0 = Date.now();

  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let json = null;

    try {
      const res = await api.asUser().requestTeamworkGraph(text, variables, operationName);
      status = res.status;
      json = await res.json().catch(() => null);
    } catch (e) {
      json = { errors: [{ message: String(e?.message || e) }] };
    }

    const errors = Array.isArray(json?.errors) ? json.errors : [];
    const firstError = errors[0]
      ? `${errors[0].extensions?.classification || errors[0].extensions?.errorType || "error"}: ${String(errors[0].message).slice(0, 160)}`
      : status >= 400
        ? `http-${status}`
        : null;

    if (!firstError && json?.data) return { ok: true, data: json.data, ms: Date.now() - t0 };

    if (attempt < 3 && TRANSIENT.test(`${firstError} ${status}`)) {
      if (opts.deadline && Date.now() > opts.deadline) {
        return { ok: false, error: firstError || "no-data", data: json?.data || null, ms: Date.now() - t0 };
      }
      await sleep(Math.min(1200, 200 * 2 ** attempt) + Math.floor(Math.random() * 250));
      continue;
    }

    return { ok: false, error: firstError || "no-data", data: json?.data || null, ms: Date.now() - t0 };
  }
}

// Reads a curated connection page by page. `field` is the root field name in
// the query. Answers { ok, nodes, complete, error }. complete=false means we
// stopped early (maxPages) or a page failed. `opts` (e.g. { deadline }) is
// passed through to twg().
export async function twgAll(opName, query, variables, field, maxPages = 4, opts = {}) {
  const nodes = [];
  let after = null;

  for (let page = 0; page < maxPages; page++) {
    const r = await twg(opName, query, { ...variables, first: PAGE_SIZE, after }, opts);
    if (!r.ok) return { ok: nodes.length > 0, nodes, complete: false, error: r.error };

    const conn = r.data?.[field];
    if (!conn || !Array.isArray(conn.edges)) return { ok: false, nodes, complete: false, error: "no-connection" };

    for (const e of conn.edges) if (e?.node) nodes.push(e.node);

    // Keep paging while the API says there is more, even when a page came back short.
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) return { ok: true, nodes, complete: true };
    after = conn.pageInfo.endCursor;
  }

  return { ok: true, nodes, complete: false, error: "stopped-after-max-pages" };
}

// Count a person's OPEN assigned work, paging the Teamwork Graph until the
// count passes `stopAbove` — past 20 the overload band is already decided,
// so there is no point reading more pages. Returns
// { count, lowerBound, complete, error, sample }: `sample` is the first few
// open nodes (for display), `lowerBound` is true when the count may be
// understated (stopped early, or more pages exist than we read), and
// `complete` is false when a page failed or maxPages ran out with more
// pages left. Callers must surface lowerBound in their notes, never present
// the count as exact when it is not.
export async function assignedWorkOpen(accountId, { maxPages = 4, stopAbove = 20, sampleSize = 5, deadline } = {}) {
  let count = 0;
  let lowerBound = false;
  let complete = true;
  let error = null;
  const sample = [];
  let after = null;

  for (let page = 0; page < maxPages; page++) {
    const r = await twg("assignedWork", Q.assignedWork, { userId: userAri(accountId), first: PAGE_SIZE, after }, { deadline });
    if (!r.ok) {
      complete = false;
      error = r.error;
      // A page that came back empty because of rate limiting is "could not
      // read", never "nothing there" — but nodes already counted stay valid.
      lowerBound = true;
      break;
    }
    const conn = r.data?.atlassianUserAssignedJiraWorkItems;
    if (!conn || !Array.isArray(conn.edges)) {
      complete = false;
      error = "no-connection";
      lowerBound = true;
      break;
    }
    for (const e of conn.edges) {
      const n = e?.node;
      if (!n) continue;
      if (isDoneStatus(n.status?.name, n.status?.statusCategory?.key)) continue;
      count += 1;
      if (sample.length < sampleSize) sample.push(n);
      if (count > stopAbove) {
        // Band already decided (>20); the true count is at least this.
        lowerBound = true;
        return { count, lowerBound, complete, error, sample };
      }
    }
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) return { count, lowerBound, complete, error, sample };
    after = conn.pageInfo.endCursor;
  }

  // Ran out of pages while the graph says there is more: the count is a
  // lower bound, not the total.
  complete = false;
  lowerBound = true;
  return { count, lowerBound, complete, error, sample };
}

export const Q = {
  userTeams: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
      edges { node { ... on AtlassianTeam { id displayName } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  teamMembers: `query OP($teamAri: ID!, $first: Int, $after: String) {
    atlassianTeamMembers(teamAri: $teamAri, first: $first, after: $after) {
      edges { node { ... on AtlassianUser { accountId name } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  assignedWork: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
      edges { node { ... on JiraWorkItem { key summary webUrl status { name statusCategory { key } } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  workItemComments: `query OP($id: ID!, $since: String!, $first: Int, $after: String) {
    jiraWorkItemComments(id: $id, since: $since, first: $first, after: $after) {
      edges { node { ... on JiraWorkItemComment { createdAt author { name ... on AtlassianUser { accountId } } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  workItemGoals: `query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemGoals(id: $id, first: $first, after: $after) {
      edges { node { ... on AtlassianGoal { name url } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
};
