// ShipGuard action tests — @forge/api is stubbed with node:test module
// mocks, so no network and no Forge runtime are needed.
// Run: npm test   (node --experimental-test-module-mocks --test ...)
//
// The fake Jira search pages 25 issues at a time (page N returns
// nextPageToken tok-N, page 5 ends), so the main riskiest query truncates
// at 25 while the release query (limit 100) reads 100 items and still
// truncates. Every search row carries the api.atlassian.com gateway
// `self` shape — the shape that used to make webUrl null — so these tests
// prove webUrl comes from serverInfo, not from the payload.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-12-07T10:00:00+07:00');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

let serverInfoOk = true;
let twgAssignedWorkFails = false;
// Suggest-owner fixtures: the graph answers per-user open counts, and
// the team roster is configurable, so the selection tests can build a
// team with mixed loads. Defaults keep the old teamOverload behaviour
// (Ana 12, Bo 12, both overloaded).
let twgMembers = [
  { accountId: 'm-1', name: 'Ana' },
  { accountId: 'm-2', name: 'Bo' },
];
let twgCounts = { 'm-1': 12, 'm-2': 12 };
let twgNoTeams = false;
let twgNoTeamsFor = new Set();
let twgFailUsers = new Set();
// One-shot empty team lists: the first userTeams call for an accountId in
// this set returns empty edges, later calls return teams — the shape of a
// rate-limited first read that the teamFor retry must ride out.
let twgEmptyTeamsOnce = new Set();
// Team lists: twgTeams is the default list every user gets; twgTeamsByUser
// overrides it per accountId, so tests can give the reporter and the asker
// different teams (shared-team preference, deterministic pick).
let twgTeams = [{ id: 'ari:cloud:identity::team/1', name: 'Team Pulse' }];
let twgTeamsByUser = new Map();
let twgNoMembers = false;
// /user/bulk fixture: per-accountId override { accountType, active }, or
// 'missing' (the id is omitted from the bulk response — unverifiable), or
// a global failure. Default: every requested id is a real active
// Atlassian user.
let twgBulkOverrides = {};
let twgBulkFails = false;
// Last URL the bulk branch received, for the URL-shape regression test
// (round 8): the live failure was a percent-encoded query string, so the
// test pins that the call carries literal accountId= params.
let lastBulkUrl = '';
// /myself fixture: how GET /rest/api/3/myself answers — 'ok' (the
// default), 'forbidden' (403), 'throws' (network error), or 'empty'
// (200 with no accountId). The asker fallback must survive all four.
let twgMyselfMode = 'ok';
// Per-team rosters: twgMembersByTeam overrides the default twgMembers
// roster for one team id (the fall-through tests need different teams
// to have different members). twgMembersFailTeams makes the teamMembers
// read error for those team ids (no fall-through on read errors).
let twgMembersByTeam = new Map();
let twgMembersFailTeams = new Set();
// Partial team lists: when set, the first userTeams page says there is
// a second page, and the second page errors — twgAll then returns
// ok:true with complete:false, and the caller must note it.
let twgTeamsPageFails = false;
// Partial member lists: same shape for teamMembers — the first page
// claims a second page exists, which errors. Lets a test drive the
// "roster empty after the filter on a partial list" headline (round 8).
let twgMembersPageFails = false;
// Corroboration fixture: the Jira count behind `assignee = "<id>" AND
// statusCategory != Done`, maxResults=21 (the openLoad cap, round 10).
// twgCorroborationCounts maps an accountId to the number of open items
// Jira returns (the graph count is raised to max(graph, Jira));
// twgCorroborationContradicts is the old boolean form (1 item) and
// still works. The fake honours the maxResults in the URL, so a Jira
// count above the cap comes back as exactly 21 rows — "at least 21",
// never the true count.
// twgCorroborationFailOnce maps an id to an HTTP status the FIRST call
// returns (the retry test: 500/429 are retried once, 400 is not);
// twgCorroborationCalls counts calls per id so tests can prove the
// retry happened (or did not). twgCorroborationFails fails every call
// with 500. twgCorroborationChecked records every id the corroboration
// branch was actually asked about, so tests can prove every displayed
// candidate was checked (round 8) — and that a rejected id never
// reached JQL at all.
let twgCorroborationContradicts = new Set();
let twgCorroborationCounts = {};
let twgCorroborationFails = false;
let twgCorroborationFailOnce = {};
let twgCorroborationCalls = new Map();
let twgCorroborationChecked = new Set();

// A clean, shippable search row: In Progress, owned, test plan, fresh.
const searchIssue = (key, { assignee = { accountId: 'a-1', displayName: 'Ana', active: true } } = {}) => ({
  key,
  self: 'https://api.atlassian.com/ex/jira/abc123/rest/api/3/issue/10001',
  fields: {
    summary: `Summary ${key}`,
    assignee,
    reporter: null,
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    issuetype: { name: 'Story' },
    priority: { name: 'Medium' },
    labels: [],
    description: 'Test plan: run the suite',
    created: daysAgo(2),
    updated: daysAgo(1),
    duedate: null,
    fixVersions: [{ name: 'v2.4' }],
    subtasks: [],
    issuelinks: [],
    resolution: null,
  },
});

// The self issue for blockingIssues: blocked by B-1, which the fake search
// never returns (invisible to the asker).
const blockingSelfIssue = () => ({
  key: 'MOBL-1',
  self: 'https://api.atlassian.com/ex/jira/abc123/rest/api/3/issue/10002',
  fields: {
    summary: 'Blocked work',
    assignee: { accountId: 'a-1', displayName: 'Ana', active: true },
    reporter: null,
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    issuetype: { name: 'Story' },
    priority: { name: 'Medium' },
    labels: [],
    description: 'Test plan: run the suite',
    created: daysAgo(2),
    updated: daysAgo(1),
    duedate: null,
    fixVersions: [],
    subtasks: [],
    issuelinks: [
      {
        type: { name: 'blocks' },
        inwardIssue: { key: 'B-1', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
      },
    ],
    resolution: null,
  },
});

const fakeRequestJira = async (url) => {
  const u = String(url);
  // The mock inspects raw JQL fragments ('parent = ', 'assignee = "..."')
  // — with a faithful `route` (below) those arrive percent-encoded, so
  // decode once for the substring checks. The /user/bulk branch below
  // deliberately keeps the RAW url: `new URL(...).searchParams` decodes
  // it itself, and that is exactly what catches a wrongly-built bulk
  // URL (encoded blob → zero accountId params).
  const d = (() => { try { return decodeURIComponent(u); } catch { return u; } })();
  if (u.includes('serverInfo')) {
    return serverInfoOk
      ? { ok: true, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) }
      : { ok: false, status: 500, json: async () => ({}) };
  }
  if (u.includes('/myself')) {
    // The current user, for the suggest-owner asker fallback when Rovo
    // supplies no accountId in the payload context. The failure modes
    // are fixtures: the fallback must degrade to "no team", never throw.
    if (twgMyselfMode === 'forbidden') return { ok: false, status: 403, json: async () => ({}) };
    if (twgMyselfMode === 'throws') throw new Error('network down');
    if (twgMyselfMode === 'empty') return { ok: true, json: async () => ({}) };
    return { ok: true, json: async () => ({ accountId: 'asker-1', displayName: 'Asker' }) };
  }
  if (u.includes('/user/bulk')) {
    // GET /rest/api/3/user/bulk?accountId=... — the bot/inactive filter.
    lastBulkUrl = u;
    // The real endpoint returns a PageBeanUser ({ values, isLast,
    // maxResults, startAt, total }), not a bare array — and the page
    // size here is capped at 10 below the requested maxResults, so the
    // code must page with startAt to see the whole roster.
    if (twgBulkFails) return { ok: false, status: 500, json: async () => ({}) };
    const params = new URL(u, 'https://x').searchParams;
    const ids = params.getAll('accountId');
    const startAt = parseInt(params.get('startAt') || '0', 10) || 0;
    const maxResults = parseInt(params.get('maxResults') || '100', 10) || 100;
    const users = [];
    for (const id of ids) {
      const over = twgBulkOverrides[id];
      if (over === 'missing') continue;
      const name = twgMembers.find((m) => m.accountId === id)?.name || id;
      users.push({ accountId: id, displayName: name, accountType: over?.accountType || 'atlassian', active: over?.active ?? true });
    }
    const pageSize = Math.min(maxResults, 10);
    const values = users.slice(startAt, startAt + pageSize);
    return { ok: true, json: async () => ({ values, isLast: startAt + values.length >= users.length, maxResults, startAt, total: users.length }) };
  }
  if (u.includes('/issue/MOBL-1')) {
    return { ok: true, json: async () => blockingSelfIssue() };
  }
  if (u.includes('/issue/MOBL-70?')) {
    // The suggest-owner fixture: unowned, High, To Do, reporter Rae, no
    // description at all (null → "" → NO_TEST_PLAN fires, raw 50).
    return {
      ok: true,
      json: async () => ({
        key: 'MOBL-70',
        self: 'https://api.atlassian.com/ex/jira/abc123/rest/api/3/issue/10003',
        fields: {
          summary: 'Release seed NO-GO unowned',
          assignee: null,
          reporter: { accountId: 'rep-1', displayName: 'Rae' },
          status: { name: 'To Do', statusCategory: { key: 'new' } },
          issuetype: { name: 'Task' },
          priority: { name: 'High' },
          labels: [],
          description: null,
          created: daysAgo(2),
          updated: daysAgo(1),
          duedate: null,
          fixVersions: [{ name: 'v2.4' }],
          subtasks: [],
          issuelinks: [],
          resolution: null,
        },
      }),
    };
  }
  if (u.includes('/issue/MOBL-56?')) {
    return { ok: true, json: async () => searchIssue('MOBL-56') };
  }
  if (u.includes('/issue/MOBL-71?')) {
    const done = searchIssue('MOBL-71');
    done.fields.status = { name: 'Done', statusCategory: { key: 'done' } };
    return { ok: true, json: async () => done };
  }
  if (d.includes('key in (')) {
    // The blocker is never returned: invisible to the asker.
    return { ok: true, json: async () => ({ issues: [] }) };
  }
  if (u.includes('/remotelink')) return { ok: true, json: async () => [] };
  if (d.includes('parent = ')) return { ok: true, json: async () => ({ issues: [] }) };
  if (u.includes('search/jql')) {
    // Corroboration: `assignee = "<id>" AND statusCategory != Done`,
    // maxResults=21 (the openLoad cap, round 10). The fake answers
    // the configured Jira count (capped at maxResults), 0 by default
    // — the graph count stands unless Jira says more.
    const corroborated = d.match(/assignee = "([^"]+)"/);
    if (corroborated) {
      const id = corroborated[1];
      twgCorroborationChecked.add(id);
      twgCorroborationCalls.set(id, (twgCorroborationCalls.get(id) || 0) + 1);
      if (twgCorroborationFailOnce[id]) {
        // One-shot: the entry is consumed, so the code's retry (500 /
        // 429) succeeds on the second call and a 400 stays failed.
        // The trigger is the entry itself, never the absolute call
        // count — that count accumulates across tests.
        const status = twgCorroborationFailOnce[id];
        delete twgCorroborationFailOnce[id];
        return { ok: false, status, json: async () => ({}) };
      }
      if (twgCorroborationFails) return { ok: false, status: 500, json: async () => ({}) };
      const jiraCount = twgCorroborationCounts[id] ?? (twgCorroborationContradicts.has(id) ? 1 : 0);
      const maxResults = parseInt((u.match(/maxResults=(\d+)/) || [])[1] || '1', 10) || 1;
      const n = Math.min(jiraCount, maxResults);
      return { ok: true, json: async () => ({ issues: Array.from({ length: n }, (_, i) => searchIssue(`W-${i}`)) }) };
    }
    if (d.includes('assignee is EMPTY')) {
      return { ok: true, json: async () => ({ issues: [searchIssue('UN-1', { assignee: null })] }) };
    }
    const page = u.includes('nextPageToken=tok-4')
      ? 4
      : u.includes('nextPageToken=tok-3')
        ? 3
        : u.includes('nextPageToken=tok-2')
          ? 2
          : u.includes('nextPageToken=tok-1')
            ? 1
            : 0;
    if (page === 4) return { ok: true, json: async () => ({ issues: [] }) };
    const issues = Array.from({ length: 25 }, (_, i) => searchIssue(`P-${page * 25 + i}`));
    return { ok: true, json: async () => ({ issues, nextPageToken: `tok-${page + 1}` }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// Fake Teamwork Graph: per-user open counts (twgCounts, default 12), a
// configurable team roster (twgMembers, default Ana + Bo), and the
// assigned-work query can be switched to failing globally
// (twgAssignedWorkFails) or for single users (twgFailUsers). Team
// membership can be emptied globally (twgNoTeams) or for single users
// (twgNoTeamsFor). The assigned-work query can be switched to failing.
const fakeRequestTeamworkGraph = async (text, variables) => {
  const t = String(text);
  // The queried user is an identity ARI; the accountId is its last segment.
  const acct = String(variables?.userId || '').split('/').pop();
  if (t.includes('atlassianUserInTeams')) {
    if (twgTeamsPageFails && variables?.after) {
      // The second page errors: twgAll returns ok:true with
      // complete:false and the teams from page one.
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    if (twgNoTeams || twgNoTeamsFor.has(acct)) {
      return {
        status: 200,
        json: async () => ({
          data: {
            atlassianUserInTeams: {
              edges: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      };
    }
    if (twgEmptyTeamsOnce.has(acct)) {
      // One transient empty read, then teams — consumed on first use.
      twgEmptyTeamsOnce.delete(acct);
      return {
        status: 200,
        json: async () => ({
          data: {
            atlassianUserInTeams: {
              edges: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      };
    }
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianUserInTeams: {
            edges: (twgTeamsByUser.get(acct) || twgTeams).map((t) => ({ node: { id: t.id, displayName: t.name } })),
            // With the partial-pages fixture on, the first page claims
            // a second page exists (which errors above).
            pageInfo: twgTeamsPageFails ? { hasNextPage: true, endCursor: 'cur-1' } : { hasNextPage: false, endCursor: null },
          },
        },
      }),
    };
  }
  if (t.includes('atlassianTeamMembers')) {
    if (twgMembersFailTeams.has(variables?.teamAri)) {
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    if (twgMembersPageFails && variables?.after) {
      // The second page errors: twgAll returns ok:true with
      // complete:false and the members from page one.
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    const roster = twgMembersByTeam.get(variables?.teamAri) || twgMembers;
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianTeamMembers: {
            edges: twgNoMembers ? [] : roster.map((m) => ({ node: { accountId: m.accountId, name: m.name } })),
            // With the partial-pages fixture on, the first page claims
            // a second page exists (which errors above).
            pageInfo: twgMembersPageFails ? { hasNextPage: true, endCursor: 'cur-1' } : { hasNextPage: false, endCursor: null },
          },
        },
      }),
    };
  }
  if (t.includes('atlassianUserAssignedJiraWorkItems')) {
    if (twgAssignedWorkFails || twgFailUsers.has(acct)) {
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    const n = twgCounts[acct] ?? 12;
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [
              ...Array.from({ length: n }, (_, i) => ({
                node: { key: `W-${i}`, summary: `work ${i}`, webUrl: `https://demo.atlassian.net/browse/W-${i}`, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
              })),
              ...Array.from({ length: 2 }, (_, i) => ({
                node: { key: `D-${i}`, summary: `done ${i}`, webUrl: `https://demo.atlassian.net/browse/D-${i}`, status: { name: 'Done', statusCategory: { key: 'done' } } },
              })),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    };
  }
  return { status: 200, json: async () => ({ data: {} }) };
};

const fakeApi = {
  asUser: () => ({ requestJira: fakeRequestJira, requestTeamworkGraph: fakeRequestTeamworkGraph }),
};
// Faithful to the real @forge/api `route` (out/safeUrl.js): once the
// template passes `?` (or `#`), every interpolated value is
// percent-encoded — EXCEPT a URLSearchParams, which passes through via
// .toString(). The naive concat this replaced hid the live bulk bug:
// resolveMemberTypes interpolated a whole pre-built query string, which
// the real route encoded into one garbage parameter, so Jira saw no
// accountId params and answered 400 while every test stayed green.
// Any future whole-string interpolation fails the same way here now.
const fakeRoute = (strings, ...values) => {
  let out = '';
  let query = false;
  strings.forEach((s, i) => {
    if (s.includes('?') || s.includes('#')) query = true;
    out += s;
    if (i < values.length) {
      const v = values[i];
      out += query ? (v instanceof URLSearchParams ? v.toString() : encodeURIComponent(v)) : v;
    }
  });
  return out;
};

mock.module('@forge/api', { exports: { default: fakeApi, route: fakeRoute } });

const { riskiestIssues, blockingIssues, releaseVersion, teamOverload, scoreBatch, suggestOwner } = await import('../src/actions.js');
const { scoreRaw } = await import('../src/enrich.js');
const { resetSiteBaseUrl } = await import('../src/site.js');

// A row link must be a real markdown link with an http(s) URL — a bare
// key is what Rovo renders as an "Unsupported content" pill.
const LINK_RE = /\]\(https?:\/\//;

describe('riskiestIssues webUrl (round 4, item 1)', () => {
  it('every row link is built from the serverInfo baseUrl, never from self', async () => {
    const r = await riskiestIssues({ projectKey: 'MOBL' });
    assert.equal(r.riskiest.length, 10);
    for (const row of r.riskiest) {
      assert.match(row.link, LINK_RE, row.key);
      assert.equal(row.link, `[${row.key}](https://demo.atlassian.net/browse/${row.key})`);
      assert.equal(row.webUrl, `https://demo.atlassian.net/browse/${row.key}`);
      // Dec 8: pre-rendered line — link, score, verdict, summary in one
      // string the agent copies exactly, so a score can never detach
      // from its link.
      assert.equal(row.line, `${row.link} — ${row.score}/100 ${row.verdict} — ${row.summary}`);
      assert.equal(row.incomplete, false);
    }
  });

  it('the truncation note is computed after the unowned merge, in the headline', async () => {
    const r = await riskiestIssues({ projectKey: 'MOBL' });
    assert.equal(r.searchedCount, 26);
    assert.equal(r.unownedIncluded, 1);
    assert.equal(r.truncated, true);
    assert.match(r.headline, /Partial scan: at least 25 match by priority; scored 26 \(25 by priority plus 1 unowned\)/);
    assert.match(r.notes.join(' '), /at least 25 match by priority; scored 26/);
  });

  it('a failed serverInfo read is loud: bare keys plus a note, never silent', async () => {
    serverInfoOk = false;
    resetSiteBaseUrl();
    try {
      const r = await riskiestIssues({ projectKey: 'MOBL' });
      for (const row of r.riskiest) assert.doesNotMatch(row.link, LINK_RE, row.key);
      assert.match(r.notes.join(' '), /have no webUrl/);
    } finally {
      serverInfoOk = true;
      resetSiteBaseUrl();
    }
  });
});

describe('blockingIssues headline (round 4, item 2a)', () => {
  it('an invisible blocker is "not visible to you", never "no linked blockers"', async () => {
    const r = await blockingIssues({ issueKey: 'MOBL-1' });
    assert.match(r.link, LINK_RE);
    assert.equal(r.line, '[MOBL-1](https://demo.atlassian.net/browse/MOBL-1) — 70/100 CAUTION — Blocked work');
    assert.match(r.headline, /blocked by 1 open item \(1 not visible to you\)/);
    assert.doesNotMatch(r.headline, /no linked blockers/);
    assert.match(r.notes.join(' '), /blocker B-1 could not be read/);
  });
});

describe('releaseVersion provisional (round 4, item 2c)', () => {
  it('never returns GO on a truncated scan, and every worst item links', async () => {
    const r = await releaseVersion({ version: 'v2.4' });
    assert.equal(r.provisional, true);
    assert.equal(r.verdict, 'CAUTION'); // all 100 scored items are GO
    assert.match(r.headline, /^Provisional \(scored 100 of at least 100\): Release v2\.4 is CAUTION/);
    for (const row of r.worst5) {
      assert.match(row.link, LINK_RE, row.key);
      assert.equal(row.line, `${row.link} — ${row.score}/100 ${row.verdict} — ${row.summary}`);
    }
  });
});

describe('teamOverload failed reads (round 4, item 2b)', () => {  it('a failed read is "could not be read", never 0 open items', async () => {
    twgAssignedWorkFails = true;
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.headline, /2 could not be read/);
      assert.equal(r.members.length, 2);
      for (const m of r.members) {
        assert.equal(m.openCount, null);
        assert.equal(m.unreadable, true);
        assert.equal(m.overloaded, false);
      }
    } finally {
      twgAssignedWorkFails = false;
    }
  });

  it('counts 12 open items per member when the graph answers', async () => {
    const r = await teamOverload({ context: { accountId: 'asker-1' } });
    assert.match(r.headline, /Ana \(12\), Bo \(12\) are overloaded/);
    assert.equal(r.members[0].openCount, 12);
  });

  it('a graph-light but Jira-heavy member shows the Jira count (round 10)', async () => {
    // Round 10: team-overload goes through the same openLoad() as
    // suggest-owner — max(graph, Jira). Ana reads 3 in the graph but
    // Jira sees 15, so she is overloaded at 15, not 3. Before this,
    // team-overload was graph-only and would have shown her at 3
    // while suggest-owner showed 15 for the same person.
    twgCounts = { 'm-1': 3, 'm-2': 12 };
    twgCorroborationCounts = { 'm-1': 15 };
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.headline, /Ana \(15\), Bo \(12\) are overloaded/);
      const ana = r.members.find((m) => m.name === 'Ana');
      assert.equal(ana.openCount, 15);
      assert.equal(ana.overloaded, true);
      assert.match(r.notes.join(' '), /Ana: Teamwork Graph showed 3; Jira shows 15 open items/);
    } finally {
      twgCorroborationCounts = {};
      twgCounts = { 'm-1': 12, 'm-2': 12 };
    }
  });

  it('a capped count says "at least 21" in the headline, never an exact 21 (round 10)', async () => {
    // Round 10: with the cap at 21, a member whose Jira count is 25
    // reads "at least 21" — an exact-looking "21 open items" would
    // be false (the true count is 25+).
    twgCounts = { 'm-1': 3, 'm-2': 3 };
    twgCorroborationCounts = { 'm-1': 25 };
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.headline, /Ana is overloaded with at least 21 open items/);
      assert.doesNotMatch(r.headline, /with 21 open items/);
      const ana = r.members.find((m) => m.name === 'Ana');
      assert.equal(ana.openCount, 21);
      assert.equal(ana.lowerBound, true);
    } finally {
      twgCorroborationCounts = {};
      twgCounts = { 'm-1': 12, 'm-2': 12 };
    }
  });

  it('an empty userTeams result is retried through teamFor', async () => {
    // Round 6: team-overload shared the latent empty-read handling —
    // it called twgAll directly. A rate-limited first read must be
    // retried, not believed as "no teams".
    twgEmptyTeamsOnce = new Set(['asker-1']);
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.headline, /Ana \(12\), Bo \(12\) are overloaded/);
    } finally {
      twgEmptyTeamsOnce = new Set();
    }
  });

  it('an empty member list is an error, never "nobody is overloaded (0 members checked)"', async () => {
    // Round 6 fail-open: rows would be empty and the headline would
    // claim nobody is above the limit on evidence of nobody at all.
    twgNoMembers = true;
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.error, /members of Team Pulse could not be read \(the team came back empty\)/);
    } finally {
      twgNoMembers = false;
    }
  });

  it('the circuit breaker stops the member reads after two consecutive failures', async () => {
    // Round 7: during an outage every further read fails the same way,
    // so after two consecutive failures the loop stops and says how
    // many members were not checked. Ana and Bo fail in a row, so Cy
    // and Di are never read — the headline counts only the two checked.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
      { accountId: 'm-4', name: 'Di' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-3': 8, 'm-4': 15 };
    twgFailUsers = new Set(['m-1', 'm-2']);
    try {
      const r = await teamOverload({ context: { accountId: 'asker-1' } });
      assert.match(r.headline, /nobody is above 10 open items \(2 members checked; 2 could not be read\)/);
      assert.equal(r.members.length, 2);
      assert.match(r.notes.join(' '), /stopped reading workloads after repeated failures \(2 members not checked\)/);
    } finally {
      twgFailUsers = new Set();
      twgMembers = [
        { accountId: 'm-1', name: 'Ana' },
        { accountId: 'm-2', name: 'Bo' },
      ];
      twgCounts = { 'm-1': 12, 'm-2': 12 };
    }
  });

  it('a named team filter resolves against the full sorted list', async () => {
    twgTeams = [
      { id: 'ari:cloud:identity::team/1', name: 'Team Pulse' },
      { id: 'ari:cloud:identity::team/2', name: 'Mobile Backend' },
    ];
    try {
      const r = await teamOverload({ team: 'mobile', context: { accountId: 'asker-1' } });
      assert.match(r.headline, /^Mobile Backend:/);
    } finally {
      twgTeams = [{ id: 'ari:cloud:identity::team/1', name: 'Team Pulse' }];
    }
  });
});

describe('incomplete rows (Dec 8)', () => {
  it('a failed assignee read flags the row incomplete but keeps the GO verdict', async () => {
    twgAssignedWorkFails = true;
    try {
      const row = await scoreRaw(searchIssue('MOBL-56'), { notes: [] });
      assert.equal(row.incomplete, true);
      // The workload signal is unknown, so nothing deducts: the GO
      // stands, disclosed as unverified — it is not capped down.
      assert.equal(row.score, 100);
      assert.equal(row.verdict, 'GO');
    } finally {
      twgAssignedWorkFails = false;
    }
  });

  it('the release headline discloses incomplete open rows', async () => {
    twgAssignedWorkFails = true;
    try {
      const r = await releaseVersion({ version: 'v2.4' });
      assert.match(r.headline, /\(some signals could not be read\)/);
      // The verdict here is provisional CAUTION because the scan was
      // truncated — it is NOT capped because of the incomplete rows.
      // The disclosure is the point, not a different verdict.
      assert.equal(r.provisional, true);
      assert.doesNotMatch(r.headline, /no open items/);
    } finally {
      twgAssignedWorkFails = false;
    }
  });
});

describe('scan vs single parity (round 5)', () => {
  // One raw fixture, scored two ways with the SAME stubbed Jira/TWG
  // answers: through scoreBatch([raw]) (the scan path behind riskiest
  // and release) and through scoreRaw(raw) (the single-issue path the
  // panel, the badge and blocking-issues use). The two must agree
  // exactly on score, rawScore, reasons and confidence — a judge
  // comparing a release answer with the issue panel sees one score,
  // never two. The mocked graph answers 12 open items for the assignee,
  // so both paths fire the same -10 overload deduction.
  const assertParity = async (raw) => {
    const { rows } = await scoreBatch([raw], []);
    const single = await scoreRaw(raw, { notes: [] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].score, single.score);
    assert.equal(rows[0].rawScore, single.rawScore);
    assert.deepEqual(rows[0].reasons, single.reasons);
    assert.equal(rows[0].confidence, single.confidence);
  };

  it('In Progress, assigned, test-planned Task agrees across paths', async () => {
    await assertParity(searchIssue('MOBL-56'));
  });

  it('Epic agrees across paths', async () => {
    const raw = searchIssue('EP-1');
    raw.fields.issuetype = { name: 'Epic' };
    await assertParity(raw);
  });
});

describe('suggestOwner (Dec 8)', () => {
  // Four members with mixed loads: Ana 12 (over), Bo 3 (lowest), Cy 8,
  // Di 15 (over). The default two-member roster (Ana 12, Bo 12) is
  // restored after every test that changes it, so the teamOverload
  // tests above keep their 12-each world.
  const fourMembers = () => {
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
      { accountId: 'm-4', name: 'Di' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-3': 8, 'm-4': 15 };
  };
  const resetMembers = () => {
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 12 };
  };
  const ask = (issueKey) => suggestOwner({ issueKey, context: { accountId: 'asker-1' } });

  it('picks the lowest load under the limit and shows every candidate count', async () => {
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 3);
      assert.equal(r.suggestion.line, 'Bo — 3 open items — lowest current load');
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.teamSource, 'shared');
      assert.equal(r.incomplete, false);
      assert.match(r.headline, /^Suggested owner for MOBL-70: Bo — 3 open items, lowest current load on Team Pulse \(shared by the reporter and you; 4 members checked\)\. Counts include only work items you can see\.$/);
      assert.doesNotMatch(r.headline, /best owner/i);
      // Candidates are auditable: lightest first, over-limit flagged.
      assert.deepEqual(r.candidates.map((c) => [c.name, c.openCount, c.overLimit]), [
        ['Bo', 3, false],
        ['Cy', 8, false],
        ['Ana', 12, true],
        ['Di', 15, true],
      ]);
      // The issue's own score rides along, same as blocking-issues.
      assert.equal(r.score, 49);
      assert.equal(r.verdict, 'NO-GO');
    } finally {
      resetMembers();
    }
  });

  it('ties break deterministically by name, and the line says so', async () => {
    twgMembers = [
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-1', name: 'Ana' },
    ];
    twgCounts = { 'm-1': 5, 'm-2': 5 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Ana');
      // The pick is alphabetical, but the line must disclose the tie
      // instead of presenting an arbitrary first pick as uniquely lowest.
      assert.equal(r.suggestion.line, 'Ana — 5 open items — lowest current load (tied at 5 with 1 other)');
      assert.equal(r.suggestion.tiedAtLowest, 1);
    } finally {
      resetMembers();
    }
  });

  it('an already-owned issue gets no suggestion', async () => {
    const r = await ask('MOBL-56');
    assert.equal(r.suggestion, null);
    assert.match(r.headline, /MOBL-56 already has an owner \(Ana\)\. No suggestion needed\./);
  });

  it('a Done issue gets no suggestion', async () => {
    const r = await ask('MOBL-71');
    assert.equal(r.suggestion, null);
    assert.match(r.headline, /MOBL-71 is Done\. No owner suggestion needed\./);
  });

  it('nobody under the limit: no suggestion, verified floor stated, no lowest person named', async () => {
    // Default roster Ana 12, Bo 12 — both over the limit. Round 10:
    // the headline states the verified floor (the minimum verified
    // count across members) and names NO lowest person — naming one
    // on a capped tie is false precision (the 8 Dec live shape named
    // Emma Paris "lowest" on a four-way tie at the cap).
    const r = await ask('MOBL-70');
    assert.equal(r.suggestion, null);
    assert.match(r.headline, /Nobody on Team Pulse is verifiably under the 10-item limit; all 2 members have at least 12 open items\./);
    assert.doesNotMatch(r.headline, /Lowest current load is/);
    assert.doesNotMatch(r.headline, /Ana|Bo/);
    assert.equal(r.candidates[0].name, 'Ana');
    assert.equal(r.candidates[0].openCount, 12);
    assert.equal(r.candidates[0].overLimit, true);
  });

  it('a failed member read flags incomplete and never reads as zero', async () => {
    fourMembers();
    twgFailUsers = new Set(['m-1']);
    try {
      const r = await ask('MOBL-70');
      // Ana's read failed, so the suggestion still goes to Bo (3) — but
      // the headline discloses the gap, and Ana is listed as unreadable.
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.incomplete, true);
      assert.match(r.headline, /\(some signals could not be read\)/);
      const ana = r.candidates.find((c) => c.name === 'Ana');
      assert.equal(ana.openCount, null);
      assert.equal(ana.unreadable, true);
    } finally {
      twgFailUsers = new Set();
      resetMembers();
    }
  });

  it('no team anywhere: no suggestion, and the headline says it may be a temporary read problem', async () => {
    twgNoTeams = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No team found for Rae to suggest an owner from; this may be a temporary read problem\./);
    } finally {
      twgNoTeams = false;
    }
  });

  it("falls back to the asker's team when the reporter has none, and says so in the headline", async () => {
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.teamSource, 'asker');
      assert.equal(r.suggestion.name, 'Bo');
      assert.match(r.headline, /on Team Pulse \(your team; the reporter has no visible team; 4 members checked\)/);
    } finally {
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });

  it('reporter and asker are the same person: the reporter lookup finds their team', async () => {
    // Dec 8 live shape the old fallback test missed: the reporter and the
    // asker are the SAME accountId (Andre reported MOBL-70 and asked about
    // it), so the reporter-first lookup itself must return their team —
    // the fallback to a different id never comes into play. There is no
    // "shared" distinction when reporter and asker are one person.
    fourMembers();
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: { accountId: 'rep-1' } });
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.teamSource, 'reporter');
      assert.equal(r.suggestion.name, 'Bo');
    } finally {
      resetMembers();
    }
  });

  it('an empty userTeams result is retried before concluding no teams', async () => {
    // Dec 8 live bug: suggest-owner answered "could not find a team" for
    // a user team-overload finds teams for. A rate-limited Teamwork Graph
    // call can come back with zero rows and no error, which reads exactly
    // like "this person has no teams" — teamFor must retry an empty
    // result before believing it.
    fourMembers();
    twgEmptyTeamsOnce = new Set(['rep-1']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.suggestion.name, 'Bo');
    } finally {
      twgEmptyTeamsOnce = new Set();
      resetMembers();
    }
  });

  it('falls back to /rest/api/3/myself when Rovo supplies no accountId', async () => {
    // team-overload errors loudly when context.accountId is absent, but
    // suggest-owner used to fall through silently to the no-team headline
    // — the asker fallback never ran. The asker is resolved from Jira
    // itself instead when the payload carries no accountId.
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: {} });
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.suggestion.name, 'Bo');
    } finally {
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });

  it('the no-team outcome is logged, like a successful suggestion', async () => {
    // Dec 8 live bug, second half: the no-team early return logged
    // nothing, so the run could not say whether the reporter id, the
    // asker id, or the graph call was at fault. Both the outcome line
    // and the team-resolution diagnostics must appear.
    twgNoTeams = true;
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
    } finally {
      console.log = origLog;
      twgNoTeams = false;
    }
    const logged = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const outcome = logged.find((o) => o.shipguard === 'suggest-owner');
    assert.ok(outcome, 'expected a suggest-owner log line');
    assert.equal(outcome.suggested, false);
    const diag = logged.find((o) => o.shipguard === 'suggest-team');
    assert.ok(diag, 'expected a suggest-team log line');
    assert.equal(diag.reporterHasId, true);
    assert.equal(diag.askerHasId, true);
    assert.equal(diag.askerFromContext, true);
    assert.equal(diag.sameId, false);
    assert.equal(diag.reporterTeams, 0);
    assert.equal(diag.askerTeams, 0);
    assert.equal(diag.sharedTeams, 0);
    assert.equal(diag.teamSource, null);
  });

  it('counts come from the same openLoad() the overload path uses', async () => {
    // Same stubbed graph answers, two actions: the counts must agree,
    // or the suggestion and the overload answer would contradict each
    // other on the same live data. Round 10: both go through the one
    // shared openLoad() helper, so this is stronger than a mock
    // agreement — it is the same code path.
    fourMembers();
    try {
      const s = await ask('MOBL-70');
      const o = await teamOverload({ context: { accountId: 'asker-1' } });
      const byName = new Map(o.members.map((m) => [m.name, m.openCount]));
      for (const c of s.candidates) {
        if (!c.unreadable) assert.equal(c.openCount, byName.get(c.name), c.name);
      }
    } finally {
      resetMembers();
    }
  });

  it('the suggest-team line is truthful when the asker id comes from /myself', async () => {
    // Round 6: the Dec 8 live line read askerHasId:false next to
    // askerFromContext:true — a contradiction, because the asker lookup
    // had not run at all and the default said true. Standalone chat
    // carries no accountId, so the asker is resolved from /myself
    // (fromContext false) and the line must say so.
    fourMembers();
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: {} });
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.teamSource, 'shared');
      assert.equal(r.suggestion.name, 'Bo');
    } finally {
      console.log = origLog;
      resetMembers();
    }
    const logged = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const diag = logged.find((o) => o.shipguard === 'suggest-team');
    assert.ok(diag, 'expected a suggest-team log line');
    assert.equal(diag.reporterHasId, true);
    assert.equal(diag.askerHasId, true);
    assert.equal(diag.askerFromContext, false);
    assert.equal(diag.sameId, false);
    assert.equal(diag.reporterTeams, 1);
    assert.equal(diag.askerTeams, 1);
    assert.equal(diag.sharedTeams, 1);
    assert.equal(diag.teamSource, 'shared');
  });

  it('a bot member is never suggested, even at 0 open items', async () => {
    // Round 6: config-fy26-bot was suggested live on MOBL-73. Bots are
    // filtered by accountType from /user/bulk, never by name.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-5', name: 'config-fy26-bot' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-5': 0 };
    twgBulkOverrides = { 'm-5': { accountType: 'app', active: true } };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.candidates.find((c) => c.name === 'config-fy26-bot'), undefined);
      assert.match(r.notes.join(' '), /1 member skipped \(bot, inactive, or unverifiable accounts cannot be suggested as owners\)/);
    } finally {
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('a bot at 0 with everyone else over the limit yields no suggestion, not the bot', async () => {
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-5', name: 'config-fy26-bot' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 12, 'm-5': 0 };
    twgBulkOverrides = { 'm-5': { accountType: 'app', active: true } };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.equal(r.candidates.find((c) => c.name === 'config-fy26-bot'), undefined);
      assert.match(r.headline, /Nobody on Team Pulse is verifiably under the 10-item limit/);
    } finally {
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('an inactive member is never suggested, even at 0 open items', async () => {
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-6', name: 'Deactivated Dan' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-6': 0 };
    twgBulkOverrides = { 'm-6': { accountType: 'atlassian', active: false } };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.candidates.find((c) => c.name === 'Deactivated Dan'), undefined);
    } finally {
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('a bulk lookup failure suggests nobody, never a bot', async () => {
    // Round 8, live 8 Dec: the bulk call failed on every run (400 —
    // the whole query string was percent-encoded by `route`), the
    // roster was kept unfiltered, and config-fy26-bot was suggested as
    // the owner. A headline warning did not stop the bot being THE
    // suggestion. A suggestion over unverified members is worse than no
    // suggestion, so the action returns honestly instead of keeping
    // the roster. This overrides the round-7 "keep the roster" approval.
    fourMembers();
    twgBulkFails = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Member types on Team Pulse could not be verified, so no owner can be suggested\./);
      assert.match(r.notes.join(' '), /member types could not be verified/);
    } finally {
      twgBulkFails = false;
      resetMembers();
    }
  });

  it('the bulk call sends literal accountId params, never one encoded blob', async () => {
    // Regression for the live 8 Dec failure: resolveMemberTypes passed
    // a whole pre-built query string through `route`, which percent-
    // encoded it into a single garbage parameter — Jira saw no
    // accountId params and answered 400, while every test stayed green
    // because the old fakeRoute was a naive concat. The faithful
    // fakeRoute above encodes like the real one, so this test fails
    // unless the call uses URLSearchParams.
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.match(lastBulkUrl, /accountId=m-2/);
      assert.doesNotMatch(lastBulkUrl, /%3D|%26/);
    } finally {
      resetMembers();
    }
  });

  it('an id the bulk call omits is excluded, never suggested', async () => {
    fourMembers();
    twgBulkOverrides = { 'm-2': 'missing' };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Cy');
      assert.equal(r.candidates.find((c) => c.name === 'Bo'), undefined);
    } finally {
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('a contradicted 0 ranks with its real Jira count instead of being dropped', async () => {
    // Round 9: a 0 from the graph can be an empty read, not an empty
    // workload. Jira returning an item where the graph said 0 used to
    // DROP the candidate (r5.6–r5.8); now it ranks with max(graph,
    // Jira) — Bo is still the lowest, at his real count of 1, and the
    // correction is disclosed in the note, the row line and the
    // headline, not hidden as a "skip".
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
      { accountId: 'm-4', name: 'Di' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 0, 'm-3': 8, 'm-4': 15 };
    twgCorroborationContradicts = new Set(['m-2']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 1);
      assert.equal(r.suggestion.corrected, true);
      assert.equal(r.suggestion.jiraCount, 1);
      assert.equal(r.suggestion.line, 'Bo — 1 open item (Teamwork Graph showed 0; Jira shows 1) — lowest current load');
      const bo = r.candidates.find((c) => c.name === 'Bo');
      assert.equal(bo.openCount, 1);
      assert.equal(bo.corrected, true);
      assert.equal(bo.line, 'Bo — 1 open item (Teamwork Graph showed 0; Jira shows 1)');
      assert.match(r.notes.join(' '), /Bo: Teamwork Graph showed 0; Jira shows 1 open item/);
      assert.match(r.headline, /Jira corrected 1 count the Teamwork Graph under-reported/);
    } finally {
      twgCorroborationContradicts = new Set();
      resetMembers();
    }
  });

  it('a regular-account bot passes the bulk filter — the filter only catches accountType app', async () => {
    // Round 8, live 8 Dec: GET /rest/api/3/user/bulk answered
    // requested:7, returned:7, eligible:7 for Mobile Backend — the
    // bulk call SUCCEEDED and config-fy26-bot's record is accountType
    // "atlassian" with active true, so the filter cannot see it. The
    // filter is correct for real Jira (system/app users are accountType
    // "app", and appType "agent" marks Rovo Agent accounts) — but a
    // pseudo-user seeded as a regular account is indistinguishable
    // from a human in every field the bulk endpoint returns
    // (accountType/active are the only type signals; appType exists
    // only when accountType is "app"; email is privacy-controlled and
    // proves nothing about bot-ness). This test PINS that premise:
    // it documents a limitation, it does not approve suggesting the
    // bot. If a reliable signal is ever found, this test is the one
    // that must change first.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-5', name: 'config-fy26-bot' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-5': 0 };
    // No bulk override: the bot's record is atlassian + active, as live.
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'config-fy26-bot');
    } finally {
      console.log = origLog;
      resetMembers();
    }
    const logged = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const bulk = logged.find((o) => o.shipguard === 'user-bulk');
    assert.ok(bulk, 'expected a user-bulk log line');
    assert.equal(bulk.requested, 3);
    assert.equal(bulk.returned, 3);
    assert.equal(bulk.eligible, 3);
    assert.equal(bulk.failed, false);
  });

  it('a corroboration flip re-sorts the candidates: the corrected member ranks down, the next real candidate drops in', async () => {
    // Round 8, live 8 Dec, re-shaped by round 9: Mobile Backend, 7
    // members, Cassi's 0 was contradicted by Jira. Under r5.8 she was
    // dropped as unverified and kept a top-5 slot while Max (0 items,
    // legitimately 0 after MOBL-70 was unassigned) was cut from the
    // displayed list. Now she ranks with her real count (1), which
    // puts her 6th — out of the displayed five by rank, not by
    // exclusion — and Max is in. The bot stays eligible here on
    // purpose: its bulk record is atlassian+active, so the filter
    // cannot see it — that premise is pinned by the test above, not
    // this one.
    twgMembers = [
      { accountId: 'm-1', name: 'Andre Andrs' },
      { accountId: 'm-2', name: 'Max Taylor' },
      { accountId: 'm-3', name: 'config-fy26-bot' },
      { accountId: 'm-4', name: 'Emma Paris' },
      { accountId: 'm-5', name: 'Jennifer Evans' },
      { accountId: 'm-6', name: 'Kevin Campbell' },
      { accountId: 'm-7', name: 'Cassi Owens' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 0, 'm-3': 0, 'm-4': 0, 'm-5': 0, 'm-6': 0, 'm-7': 0 };
    twgCorroborationContradicts = new Set(['m-7']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'config-fy26-bot');
      assert.equal(r.candidates.find((c) => c.name === 'Max Taylor')?.openCount, 0);
      assert.equal(r.candidates.find((c) => c.name === 'Cassi Owens'), undefined);
      assert.match(r.headline, /7 members checked/);
      assert.match(r.headline, /Jira corrected 1 count the Teamwork Graph under-reported/);
      assert.match(r.notes.join(' '), /Cassi Owens: Teamwork Graph showed 0; Jira shows 1 open item/);
    } finally {
      twgCorroborationContradicts = new Set();
      resetMembers();
    }
  });

  it('every displayed 0 is corroborated: a second false zero ranks at 1 and the tie recomputes from the verified set', async () => {
    // Round 8 (the corroboration hole), re-shaped by round 9: the old
    // loop stopped at the first clean 0 — the suggested candidate —
    // so the other displayed 0s were never checked, and "tied at 0
    // with 4 others" rested on the same uncorroborated zeros Cassi
    // proved can be false. Here Cassi AND Emma both read 0 in the
    // graph but Jira contradicts both: both rank at their real count
    // (1). Emma drops out of the displayed five (6th, behind Cassi
    // alphabetically); Cassi stays in at 1; Max stays in at 0.
    twgMembers = [
      { accountId: 'm-1', name: 'Andre Andrs' },
      { accountId: 'm-2', name: 'Max Taylor' },
      { accountId: 'm-3', name: 'config-fy26-bot' },
      { accountId: 'm-4', name: 'Emma Paris' },
      { accountId: 'm-5', name: 'Jennifer Evans' },
      { accountId: 'm-6', name: 'Kevin Campbell' },
      { accountId: 'm-7', name: 'Cassi Owens' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 0, 'm-3': 0, 'm-4': 0, 'm-5': 0, 'm-6': 0, 'm-7': 0 };
    twgCorroborationContradicts = new Set(['m-7', 'm-4']);
    twgCorroborationChecked.clear();
    try {
      const r = await ask('MOBL-70');
      // The bot is still the suggestion: its bulk record is
      // atlassian+active, so the filter cannot see it — pinned by the
      // premise test above, not this one.
      assert.equal(r.suggestion.name, 'config-fy26-bot');
      // Emma ranks at 1 and drops out of the displayed list (the
      // hole: the old code never checked her); Cassi ranks at 1 too
      // and stays in as the 5th displayed row; Max stays in at 0.
      assert.equal(r.candidates.find((c) => c.name === 'Emma Paris'), undefined);
      assert.equal(r.candidates.find((c) => c.name === 'Cassi Owens')?.openCount, 1);
      assert.equal(r.candidates.find((c) => c.name === 'Cassi Owens')?.corrected, true);
      assert.equal(r.candidates.find((c) => c.name === 'Max Taylor')?.openCount, 0);
      assert.match(r.headline, /7 members checked/);
      assert.match(r.headline, /Jira corrected 2 counts the Teamwork Graph under-reported/);
      // The tie counts only verified 0s: config + Jennifer + Kevin +
      // Max = 4 verified at 0, so "tied at 0 with 3 others" — not 5.
      assert.equal(r.suggestion.tiedAtLowest, 3);
      assert.match(r.suggestion.line, /tied at 0 with 3 others/);
      // And every displayed 0 was actually checked, not just the first:
      // openLoad checks the whole roster up front (round 10), so all
      // seven members were corroborated — the old two-pass shape
      // (first pass config/Emma/Jennifer/Kevin/Max, second pass Cassi
      // after her correction promoted her) is gone.
      for (const id of ['m-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7']) {
        assert.ok(twgCorroborationChecked.has(id), `expected ${id} to be corroborated`);
      }
      assert.match(r.notes.join(' '), /Emma Paris: Teamwork Graph showed 0; Jira shows 1 open item/);
    } finally {
      twgCorroborationContradicts = new Set();
      twgCorroborationChecked.clear();
      resetMembers();
    }
  });

  it('all 0-count candidates contradicted: both rank at 1 and the lowest is still suggested', async () => {
    // Round 9: the old headline ("the lowest-load members could not
    // be verified, so no owner can be suggested") belonged to the
    // drop-on-contradiction world. Now a contradicted 0 ranks with
    // its real Jira count: Ana and Bo are both at 1, Ana wins the
    // alphabetical tie-break, and the correction is disclosed.
    twgCounts = { 'm-1': 0, 'm-2': 0 };
    twgCorroborationContradicts = new Set(['m-1', 'm-2']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Ana');
      assert.equal(r.suggestion.openCount, 1);
      assert.equal(r.suggestion.tiedAtLowest, 1);
      assert.match(r.suggestion.line, /tied at 1 with 1 other/);
      assert.match(r.headline, /Jira corrected 2 counts the Teamwork Graph under-reported/);
    } finally {
      twgCorroborationContradicts = new Set();
      resetMembers();
    }
  });

  it('a lower Jira count never lowers the graph count: max(graph, Jira)', async () => {
    // Round 9: fail toward higher load. Jira returning fewer items
    // than the graph reported is not a correction — the graph count
    // stands, and no correction is disclosed.
    fourMembers();
    twgCorroborationCounts = { 'm-2': 1 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 3);
      assert.equal(r.suggestion.corrected, false);
      assert.equal(r.suggestion.jiraCount, 1);
      assert.equal(r.suggestion.line, 'Bo — 3 open items — lowest current load');
      assert.doesNotMatch(r.headline, /Jira corrected/);
      assert.doesNotMatch(r.notes.join(' '), /Teamwork Graph showed/);
    } finally {
      twgCorroborationCounts = {};
      resetMembers();
    }
  });

  it('Release Squad live shape: Ryan at 1 (corroborated, non-zero) is suggested over four capped members', async () => {
    // Round 10, live 8 Dec (verified by hand in Jira, 13:57–13:58
    // WIB): Jennifer 1,083, Emma 34, Kevin 28, Andre 31 — all four
    // cap at 21 ("at least 21"). Ryan was reassigned down to 1 open
    // item (ITO-9623, kept by an Automation for Jira rule) — so
    // max(graph 0, Jira 1) = 1, verified against Jira, and he is the
    // clear winner by far. This is the redefined hard stop: ONE live
    // suggestion end to end on a corroborated NON-ZERO candidate.
    // The re-sort, overLimit, suggestion and tie are all recomputed
    // from the final counts: a stale order here would still suggest
    // nobody.
    twgMembers = [
      { accountId: 'm-1', name: 'Andre Andrs' },
      { accountId: 'm-2', name: 'Kevin Campbell' },
      { accountId: 'm-3', name: 'Emma Paris' },
      { accountId: 'm-4', name: 'Jennifer Evans' },
      { accountId: 'm-5', name: 'Ryan Lee' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 8, 'm-3': 5, 'm-4': 3, 'm-5': 0 };
    twgCorroborationCounts = { 'm-1': 31, 'm-2': 28, 'm-3': 34, 'm-4': 1083, 'm-5': 1 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Ryan Lee');
      assert.equal(r.suggestion.openCount, 1);
      assert.equal(r.suggestion.corrected, true);
      assert.equal(r.suggestion.jiraCount, 1);
      assert.equal(r.suggestion.tiedAtLowest, 0);
      assert.equal(r.suggestion.line, 'Ryan Lee — 1 open item (Teamwork Graph showed 0; Jira shows 1) — lowest current load');
      const jennifer = r.candidates.find((c) => c.name === 'Jennifer Evans');
      assert.equal(jennifer.openCount, 21);
      assert.equal(jennifer.lowerBound, true);
      assert.equal(jennifer.overLimit, true);
      assert.equal(jennifer.corrected, true);
      assert.equal(jennifer.line, 'Jennifer Evans — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 3; Jira shows at least 21)');
      const emma = r.candidates.find((c) => c.name === 'Emma Paris');
      assert.equal(emma.openCount, 21);
      assert.equal(emma.line, 'Emma Paris — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 5; Jira shows at least 21)');
      const kevin = r.candidates.find((c) => c.name === 'Kevin Campbell');
      assert.equal(kevin.openCount, 21);
      assert.equal(kevin.line, 'Kevin Campbell — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 8; Jira shows at least 21)');
      const andre = r.candidates.find((c) => c.name === 'Andre Andrs');
      assert.equal(andre.openCount, 21);
      assert.equal(andre.line, 'Andre Andrs — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 12; Jira shows at least 21)');
      assert.match(r.notes.join(' '), /Ryan Lee: Teamwork Graph showed 0; Jira shows 1 open item/);
      assert.match(r.headline, /Jira corrected 5 counts the Teamwork Graph under-reported/);
      assert.match(r.headline, /5 members checked/);
      // Never display "21 open items" as an exact count.
      assert.doesNotMatch(r.headline, /21 open items, lowest/);
      assert.doesNotMatch(jennifer.line, /— 21 open items/);
    } finally {
      twgCorroborationCounts = {};
      resetMembers();
    }
  });

  it('Release Squad all-at-cap shape: nobody under the limit, headline carries the correction clause and the verified floor', async () => {
    // Round 10 headline fixes (a)+(b), live 8 Dec before the Ryan
    // reassignment: all five members corroborated to "at least 21",
    // so there is no suggestion — and the headline must carry BOTH
    // the "Jira corrected 5 counts" clause (it was missing live in
    // the nobody path) AND the verified floor, naming NO lowest
    // person (the live headline named Emma Paris "lowest" on a
    // capped four-way tie — false precision). The live Ryan count
    // was 20 (exact, floor 20); this test uses 25 to put all five at
    // the cap — the capped-tie case the headline fix targets, where
    // the floor becomes 21.
    twgMembers = [
      { accountId: 'm-1', name: 'Andre Andrs' },
      { accountId: 'm-2', name: 'Kevin Campbell' },
      { accountId: 'm-3', name: 'Emma Paris' },
      { accountId: 'm-4', name: 'Jennifer Evans' },
      { accountId: 'm-5', name: 'Ryan Lee' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 8, 'm-3': 5, 'm-4': 3, 'm-5': 0 };
    twgCorroborationCounts = { 'm-1': 31, 'm-2': 28, 'm-3': 34, 'm-4': 1083, 'm-5': 25 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Nobody on Team Pulse is verifiably under the 10-item limit; all 5 members have at least 21 open items; Jira corrected 5 counts the Teamwork Graph under-reported\./);
      assert.doesNotMatch(r.headline, /Lowest current load is/);
      assert.doesNotMatch(r.headline, /Emma Paris|Jennifer Evans|Kevin Campbell|Andre Andrs|Ryan Lee/);
      assert.equal(r.candidates.length, 5);
      assert.ok(r.candidates.every((c) => c.overLimit));
      assert.ok(r.candidates.every((c) => c.openCount === 21 && c.lowerBound));
      assert.equal(r.candidates.find((c) => c.name === 'Ryan Lee').line, 'Ryan Lee — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 0; Jira shows at least 21)');
    } finally {
      twgCorroborationCounts = {};
      resetMembers();
    }
  });

  it('cap 21: a Jira count of 20 is exact, a Jira count of 25 is "at least 21" — both bands decidable', async () => {
    // Round 10: the corroboration cap moves 11 -> 21 so BOTH overload
    // bands are decidable — an exact 20 is overloaded (11–20), and
    // a count at the cap is "at least 21", severely overloaded (21+).
    // Never display an exact count at the cap.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-3': 8 };
    twgCorroborationCounts = { 'm-2': 20, 'm-3': 25 };
    try {
      const r = await ask('MOBL-70');
      const bo = r.candidates.find((c) => c.name === 'Bo');
      assert.equal(bo.openCount, 20);
      assert.equal(bo.lowerBound, false);
      assert.equal(bo.overLimit, true);
      assert.equal(bo.line, 'Bo — 20 open items (over the 10-item limit) (Teamwork Graph showed 3; Jira shows 20)');
      const cy = r.candidates.find((c) => c.name === 'Cy');
      assert.equal(cy.openCount, 21);
      assert.equal(cy.lowerBound, true);
      assert.equal(cy.overLimit, true);
      assert.equal(cy.line, 'Cy — at least 21 open items (over the 10-item limit) (Teamwork Graph showed 8; Jira shows at least 21)');
      assert.doesNotMatch(cy.line, /— 21 open items/);
    } finally {
      twgCorroborationCounts = {};
      resetMembers();
    }
  });

  it('a non-zero count is corroborated too: a 3 contradicted to 6 re-ranks below a 5', async () => {
    // Round 9: ranking among non-zeros used to rely on the graph
    // alone, so Jennifer's "3" could really be 6 and rank below
    // Emma. Now every displayed candidate is checked: Jennifer's
    // Jira count is 6, Emma's stays 5, and Emma is suggested.
    twgMembers = [
      { accountId: 'm-1', name: 'Andre Andrs' },
      { accountId: 'm-2', name: 'Kevin Campbell' },
      { accountId: 'm-3', name: 'Emma Paris' },
      { accountId: 'm-4', name: 'Jennifer Evans' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 8, 'm-3': 5, 'm-4': 3 };
    twgCorroborationCounts = { 'm-4': 6 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Emma Paris');
      assert.equal(r.suggestion.openCount, 5);
      const jennifer = r.candidates.find((c) => c.name === 'Jennifer Evans');
      assert.equal(jennifer.openCount, 6);
      assert.equal(jennifer.corrected, true);
      assert.equal(jennifer.line, 'Jennifer Evans — 6 open items (Teamwork Graph showed 3; Jira shows 6)');
      assert.match(r.notes.join(' '), /Jennifer Evans: Teamwork Graph showed 3; Jira shows 6 open items/);
    } finally {
      twgCorroborationCounts = {};
      resetMembers();
    }
  });

  it('the split wording: a contradiction line and a check-failed line are distinguishable', async () => {
    // Round 9: "Teamwork Graph showed 0; Jira shows N open" versus
    // "check failed; workload unverified" must read as two different
    // facts, in the notes and in the rows — not one vague "could not
    // be verified". Bo is contradicted (0 → 1); Cy's check fails
    // with a 400 (not retried), so his graph count stays, flagged.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
      { accountId: 'm-4', name: 'Di' },
    ];
    twgCounts = { 'm-1': 12, 'm-2': 0, 'm-3': 8, 'm-4': 15 };
    twgCorroborationContradicts = new Set(['m-2']);
    twgCorroborationFailOnce = { 'm-3': 400 };
    // The call counter accumulates across tests, so the retry
    // assertion is a delta, not an absolute count.
    const callsBefore = twgCorroborationCalls.get('m-3') || 0;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 1);
      const cy = r.candidates.find((c) => c.name === 'Cy');
      assert.equal(cy.openCount, 8);
      assert.equal(cy.checkFailed, true);
      assert.equal(cy.line, 'Cy — 8 open items — check failed; workload unverified');
      assert.equal(twgCorroborationCalls.get('m-3') - callsBefore, 1);
      assert.match(r.notes.join(' '), /Bo: Teamwork Graph showed 0; Jira shows 1 open item/);
      assert.match(r.notes.join(' '), /Cy's workload could not be corroborated against Jira \(Jira search failed \(400\)\)/);
      assert.match(r.headline, /Jira corrected 1 count the Teamwork Graph under-reported/);
      assert.match(r.headline, /could not verify the workload against Jira/);
      assert.equal(r.incomplete, true);
    } finally {
      twgCorroborationContradicts = new Set();
      twgCorroborationFailOnce = {};
      resetMembers();
    }
  });

  it('a 500 on the check is retried once and then succeeds', async () => {
    // Round 9: the r5.8 checkedIds set stopped any retry, so one
    // transient error became a permanent "unverified" and looked
    // systematic. A 500 is retried once; on success the candidate is
    // verified and the response is not incomplete. The call counter
    // accumulates across tests, so the retry assertion is a delta.
    fourMembers();
    twgCorroborationFailOnce = { 'm-2': 500 };
    const callsBefore = twgCorroborationCalls.get('m-2') || 0;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 3);
      assert.equal(r.incomplete, false);
      assert.equal(twgCorroborationCalls.get('m-2') - callsBefore, 2);
      assert.doesNotMatch(r.headline, /could not verify the workload against Jira/);
    } finally {
      twgCorroborationFailOnce = {};
      resetMembers();
    }
  });

  it('a 429 on the check is retried once and then succeeds', async () => {
    fourMembers();
    twgCorroborationFailOnce = { 'm-2': 429 };
    const callsBefore = twgCorroborationCalls.get('m-2') || 0;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.incomplete, false);
      assert.equal(twgCorroborationCalls.get('m-2') - callsBefore, 2);
    } finally {
      twgCorroborationFailOnce = {};
      resetMembers();
    }
  });

  it('a 400 on the check is not retried: one call, candidate kept, incomplete flagged', async () => {
    fourMembers();
    twgCorroborationFailOnce = { 'm-2': 400 };
    const callsBefore = twgCorroborationCalls.get('m-2') || 0;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 3);
      assert.equal(r.incomplete, true);
      assert.equal(twgCorroborationCalls.get('m-2') - callsBefore, 1);
      assert.match(r.notes.join(' '), /Bo's workload could not be corroborated against Jira \(Jira search failed \(400\)\)/);
      assert.match(r.headline, /could not verify the workload against Jira/);
    } finally {
      twgCorroborationFailOnce = {};
      resetMembers();
    }
  });

  it('the suggest-owner log line counts contradictions, check errors and status classes', async () => {
    // Round 9: the Ryan round cost a debugging cycle because the log
    // could not say whether a 0 was contradicted or its check had
    // failed. The counters say so now — counts and flags only, no ids.
    // Bo's graph count is 3, so the contradiction needs a Jira count
    // above it (6), not the 1-item boolean fixture — max(graph, Jira)
    // only corrects upward.
    fourMembers();
    twgCorroborationCounts = { 'm-2': 6 };
    twgCorroborationFailOnce = { 'm-3': 400 };
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      await ask('MOBL-70');
    } finally {
      console.log = origLog;
      twgCorroborationCounts = {};
      twgCorroborationFailOnce = {};
      resetMembers();
    }
    const logged = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const outcome = logged.find((o) => o.shipguard === 'suggest-owner');
    assert.ok(outcome, 'expected a suggest-owner log line');
    assert.equal(outcome.contradicted, 1);
    assert.equal(outcome.checkErrors, 1);
    assert.deepEqual(outcome.errorClasses, { '4xx': 1 });
    assert.equal(outcome.suggested, true);
  });

  it('nobody under the limit and a check failed: the honest headline is the verification failure', async () => {
    // Round 9: with nobody under the limit AND a failed check, the
    // limit claim itself is unverified — a member's graph count might
    // be wrong — so the headline says so instead of asserting
    // "nobody is under the limit" on unverified data.
    twgCorroborationFails = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /The lowest-load members on Team Pulse could not be verified against Jira, so no owner can be suggested\./);
      assert.doesNotMatch(r.headline, /Nobody on Team Pulse is under the 10 open-item limit/);
    } finally {
      twgCorroborationFails = false;
      resetMembers();
    }
  });

  it('a failed corroboration keeps the candidate and flags incomplete', async () => {
    twgCounts = { 'm-1': 12, 'm-2': 0 };
    twgCorroborationFails = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.incomplete, true);
      assert.match(r.notes.join(' '), /Bo's workload could not be corroborated against Jira/);
      assert.match(r.headline, /\(some signals could not be read\)/);
      // Round 7: same as the bulk failure — the verification gap must
      // be in the headline, not only in the notes the agent drops.
      assert.match(r.headline, /could not verify the workload against Jira/);
    } finally {
      twgCorroborationFails = false;
      resetMembers();
    }
  });

  it('a malicious accountId never reaches JQL: validation fails the check, candidate kept, incomplete flagged', async () => {
    // Round 8: JQL is built by interpolation, so the id is validated
    // against a safe pattern before the query is built — a quote or a
    // space in the id must fail the check, never a JQL string. The
    // checked-set proves the id never reached the search at all.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'x" OR 1=1 --', name: 'Mallory' },
    ];
    twgCounts = { 'm-1': 12, 'x" OR 1=1 --': 0 };
    twgCorroborationChecked.clear();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Mallory');
      assert.equal(r.incomplete, true);
      assert.equal(twgCorroborationChecked.has('x" OR 1=1 --'), false);
      assert.match(r.notes.join(' '), /Mallory's workload could not be corroborated against Jira \(invalid accountId\)/);
      assert.match(r.headline, /could not verify the workload against Jira/);
    } finally {
      twgCorroborationChecked.clear();
      resetMembers();
    }
  });

  it('a realistic accountId with a colon passes validation', async () => {
    // Round 8: real Atlassian accountIds look like
    // "712020:151070dc-..." — the safe pattern must accept ':' or
    // every real user would fail corroboration.
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: '712020:abc-def-123', name: 'Rae' },
    ];
    twgCounts = { 'm-1': 12, '712020:abc-def-123': 0 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Rae');
      assert.equal(r.incomplete, false);
      assert.doesNotMatch(r.headline, /could not verify the workload against Jira/);
    } finally {
      resetMembers();
    }
  });

  it('an empty member list is "could not be read (the team came back empty)", never a suggestion from nobody', async () => {
    // Round 8: the empty-team wording must differ from the roster
    // going empty AFTER the bot/inactive filter — a team with no
    // members at all is a different fact from members existing but
    // none eligible.
    twgNoMembers = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Members of Team Pulse could not be read \(the team came back empty\)\./);
      assert.doesNotMatch(r.headline, /No active members/);
    } finally {
      twgNoMembers = false;
    }
  });

  it('a roster empty after the filter on a partial list says so, not "the team came back empty"', async () => {
    // Round 8: members exist but none is eligible (all app-type), and
    // the member list is partial — so unusability cannot be concluded
    // and the headline must not read as the empty-team case.
    twgMembersPageFails = true;
    twgBulkOverrides = {
      'm-1': { accountType: 'app', active: true },
      'm-2': { accountType: 'app', active: true },
    };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Members of Team Pulse could not be read \(no eligible members in the partial list\)\./);
      assert.doesNotMatch(r.headline, /the team came back empty/);
      assert.doesNotMatch(r.headline, /No active members/);
    } finally {
      twgMembersPageFails = false;
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('a named team is used when the user asks for it', async () => {
    twgTeams = [
      { id: 'ari:cloud:identity::team/1', name: 'Team Pulse' },
      { id: 'ari:cloud:identity::team/2', name: 'Mobile Backend' },
    ];
    fourMembers();
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', team: 'mobile', context: { accountId: 'asker-1' } });
      assert.equal(r.team, 'Mobile Backend');
      assert.equal(r.teamSource, 'named');
      assert.equal(r.suggestion.name, 'Bo');
      assert.match(r.headline, /on Mobile Backend \(the team you named; 4 members checked\)/);
    } finally {
      twgTeams = [{ id: 'ari:cloud:identity::team/1', name: 'Team Pulse' }];
      resetMembers();
    }
  });

  it('a named team that matches nothing is an error', async () => {
    const r = await suggestOwner({ issueKey: 'MOBL-70', team: 'zzz', context: { accountId: 'asker-1' } });
    assert.match(r.error, /No team matching "zzz" found among the reporter's and your teams\./);
  });

  it('the reporter-first team is deterministic by id, and a shared team wins', async () => {
    // The reporter is in two teams, returned in reverse id order — the
    // pick must still be the lowest id, not whichever came first.
    // The asker is only in Team A, so Team A is shared and wins over
    // the reporter's first team by the shared rule.
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
      ]],
      ['asker-1', [{ id: 'ari:cloud:identity::team/a', name: 'Team A' }]],
    ]);
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team A');
      assert.equal(r.teamSource, 'shared');
      assert.equal(r.teamsConsidered, 1);
      assert.match(r.headline, /on Team A \(shared by the reporter and you; 4 members checked\)/);
    } finally {
      twgTeamsByUser = new Map();
      resetMembers();
    }
  });

  it('with no shared team the reporter-first team wins, and the headline says how many were possible', async () => {
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
      ]],
      ['asker-1', [{ id: 'ari:cloud:identity::team/c', name: 'Team C' }]],
    ]);
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team A');
      assert.equal(r.teamSource, 'reporter');
      assert.equal(r.teamsConsidered, 2);
      assert.match(r.headline, /on Team A \(the reporter's team, 1 of 2 teams; 4 members checked\)/);
    } finally {
      twgTeamsByUser = new Map();
      resetMembers();
    }
  });

  it('all member reads fail: no suggestion, never a suggestion over no load data', async () => {
    // Round 7 possible fail-open: the live Dec 8 call logged
    // suggested:true with failedReads:5. A suggestion built with all
    // workload reads failed means "lowest current load" over no load
    // data at all. Candidates with openCount null can never be picked,
    // and an all-null roster yields suggested:false. (The circuit
    // breaker fires first here — two consecutive failures stop the
    // rest — so the guard itself is proven by the mixed-read test
    // below, which keeps null rows next to readable ones.)
    twgMembers = [
      { accountId: 'm-1', name: 'Ana' },
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-3', name: 'Cy' },
      { accountId: 'm-4', name: 'Di' },
      { accountId: 'm-5', name: 'Eve' },
    ];
    twgCounts = { 'm-1': 3, 'm-2': 0, 'm-3': 8, 'm-4': 15, 'm-5': 1 };
    twgAssignedWorkFails = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Every member's workload on Team Pulse could not be read, so no owner can be suggested\./);
      assert.match(r.notes.join(' '), /stopped reading workloads after repeated failures/);
      for (const c of r.candidates) assert.equal(c.unreadable, true);
    } finally {
      twgAssignedWorkFails = false;
      resetMembers();
    }
  });

  it('a failed read never outranks a readable member, and non-consecutive failures do not trip the breaker', async () => {
    // Round 7 fail-open guard, isolated from the breaker: Ana and Cy
    // fail (non-consecutive, so no trip), Bo and Di read fine. The
    // null-count rows must never be picked, and the suggestion must
    // come from the readable members.
    fourMembers();
    twgFailUsers = new Set(['m-1', 'm-3']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Bo');
      assert.equal(r.suggestion.openCount, 3);
      assert.equal(r.incomplete, true);
      const ana = r.candidates.find((c) => c.name === 'Ana');
      const cy = r.candidates.find((c) => c.name === 'Cy');
      assert.equal(ana.openCount, null);
      assert.equal(ana.unreadable, true);
      assert.equal(cy.openCount, null);
      assert.equal(cy.unreadable, true);
      assert.doesNotMatch(r.notes.join(' '), /stopped reading workloads/);
    } finally {
      twgFailUsers = new Set();
      resetMembers();
    }
  });

  it('a roster over the bulk page size is fully resolved, never silently dropped', async () => {
    // Round 7: GET /rest/api/3/user/bulk returns a PageBeanUser, and
    // the page size here is capped at 10 — a 12-member roster needs
    // two pages. The lowest-load member is the 12th, so paging it in
    // is the only way the suggestion can be right.
    twgMembers = Array.from({ length: 12 }, (_, i) => ({ accountId: `m-${i + 1}`, name: `M${i + 1}` }));
    twgCounts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`m-${i + 1}`, 5]));
    twgCounts['m-12'] = 0;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'M12');
      assert.equal(r.suggestion.openCount, 0);
    } finally {
      resetMembers();
    }
  });

  it('a partial team list is noted, never silently trusted to pick the team', async () => {
    // Round 7: twgAll can return ok:true with complete:false when a
    // later page fails, and teamFor used to ignore it — a partial list
    // sorted by id can change teams[0]. The team is still picked from
    // the partial list, but the headline's notes must say so.
    twgTeamsPageFails = true;
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.suggestion.name, 'Bo');
      assert.match(r.notes.join(' '), /team list may be incomplete/);
    } finally {
      twgTeamsPageFails = false;
      resetMembers();
    }
  });

  it('identical notes are deduplicated', async () => {
    // Round 7 note spam: the live call emitted 9 notes for 5 identical
    // failed reads. Five identical failures must produce the note once.
    fourMembers();
    twgAssignedWorkFails = true;
    try {
      const r = await ask('MOBL-70');
      const reads = r.notes.filter((n) => n === 'assigned work could not be read (service temporarily unavailable)');
      assert.equal(reads.length, 1);
    } finally {
      twgAssignedWorkFails = false;
      resetMembers();
    }
  });

  it('more than one team possible: the headline says how to choose', async () => {
    // Round 7: team order by id is deterministic but meaningless —
    // Team Atlas for a mobile issue is arbitrary. When more than one
    // team was possible, the headline must say how to choose one.
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
      ['asker-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
    ]);
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team A');
      assert.equal(r.teamSource, 'shared');
      assert.equal(r.teamsConsidered, 2);
      assert.match(r.headline, /Say "from <team>" to choose a different team\./);
    } finally {
      twgTeamsByUser = new Map();
      resetMembers();
    }
  });

  it('falls through to the next team when the first has no eligible members', async () => {
    // Round 7: a team whose whole roster is bots/inactive is
    // deterministically unusable — try the next team (cap 3) and
    // disclose the skip in the headline. Team A (first by id) has
    // only the bot; Team B has Bo and Ana.
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
      ['asker-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
    ]);
    twgMembersByTeam = new Map([
      ['ari:cloud:identity::team/a', [{ accountId: 'm-5', name: 'config-fy26-bot' }]],
      ['ari:cloud:identity::team/b', [
        { accountId: 'm-2', name: 'Bo' },
        { accountId: 'm-1', name: 'Ana' },
      ]],
    ]);
    twgCounts = { 'm-1': 12, 'm-2': 3, 'm-5': 0 };
    twgBulkOverrides = { 'm-5': { accountType: 'app', active: true } };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team B');
      assert.equal(r.teamSource, 'shared');
      assert.equal(r.suggestion.name, 'Bo');
      assert.match(r.headline, /Team A had no eligible members/);
      assert.match(r.headline, /on Team B \(shared by the reporter and you; 2 members checked/);
    } finally {
      twgTeamsByUser = new Map();
      twgMembersByTeam = new Map();
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('a read error on the first team does not fall through', async () => {
    // Round 7: the Dec 8 outage was global — Team Pulse failed 8
    // minutes after Team Atlas with the same error, so the next team
    // would have failed too. A read error returns immediately.
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
      ['asker-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
    ]);
    twgMembersFailTeams = new Set(['ari:cloud:identity::team/a']);
    fourMembers();
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.equal(r.team, 'Team A');
      assert.match(r.headline, /Members of Team A could not be read\./);
      assert.doesNotMatch(r.headline, /Team B/);
    } finally {
      twgTeamsByUser = new Map();
      twgMembersFailTeams = new Set();
      resetMembers();
    }
  });

  it('a named team with no eligible members does not fall through to unnamed teams', async () => {
    // Round 7: falling through would override an explicit choice — the
    // user asked for Mobile Backend, not "any team with members".
    twgTeams = [
      { id: 'ari:cloud:identity::team/1', name: 'Team Pulse' },
      { id: 'ari:cloud:identity::team/2', name: 'Mobile Backend' },
    ];
    twgMembersByTeam = new Map([
      ['ari:cloud:identity::team/2', [{ accountId: 'm-5', name: 'config-fy26-bot' }]],
    ]);
    twgBulkOverrides = { 'm-5': { accountType: 'app', active: true } };
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', team: 'mobile', context: { accountId: 'asker-1' } });
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No active members on Mobile Backend to suggest an owner from\./);
      assert.doesNotMatch(r.headline, /Team Pulse/);
    } finally {
      twgTeams = [{ id: 'ari:cloud:identity::team/1', name: 'Team Pulse' }];
      twgMembersByTeam = new Map();
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('every team unusable: the headline names all of them', async () => {
    twgTeamsByUser = new Map([
      ['rep-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
      ['asker-1', [
        { id: 'ari:cloud:identity::team/a', name: 'Team A' },
        { id: 'ari:cloud:identity::team/b', name: 'Team B' },
      ]],
    ]);
    twgMembersByTeam = new Map([
      ['ari:cloud:identity::team/a', [{ accountId: 'm-5', name: 'config-fy26-bot' }]],
      ['ari:cloud:identity::team/b', [{ accountId: 'm-6', name: 'other-bot' }]],
    ]);
    twgBulkOverrides = {
      'm-5': { accountType: 'app', active: true },
      'm-6': { accountType: 'app', active: true },
    };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No active members on Team A, Team B to suggest an owner from\./);
    } finally {
      twgTeamsByUser = new Map();
      twgMembersByTeam = new Map();
      twgBulkOverrides = {};
      resetMembers();
    }
  });

  it('/myself returning 403 degrades to no team, never throws', async () => {
    // Round 7: the /myself path is defense-in-depth for a precondition
    // never observed live (Rovo always supplies the id), so it is
    // covered by unit tests — success, 403, network error, missing
    // accountId. With the reporter teamless and no asker id, there is
    // no team to suggest from.
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    twgMyselfMode = 'forbidden';
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: {} });
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No team found for Rae to suggest an owner from; this may be a temporary read problem\./);
    } finally {
      twgMyselfMode = 'ok';
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });

  it('/myself throwing a network error degrades to no team, never throws', async () => {
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    twgMyselfMode = 'throws';
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: {} });
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No team found for Rae to suggest an owner from; this may be a temporary read problem\./);
    } finally {
      twgMyselfMode = 'ok';
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });

  it('/myself returning no accountId degrades to no team, never throws', async () => {
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    twgMyselfMode = 'empty';
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: {} });
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /No team found for Rae to suggest an owner from; this may be a temporary read problem\./);
    } finally {
      twgMyselfMode = 'ok';
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });
});
