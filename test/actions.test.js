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
  if (u.includes('serverInfo')) {
    return serverInfoOk
      ? { ok: true, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) }
      : { ok: false, status: 500, json: async () => ({}) };
  }
  if (u.includes('/myself')) {
    // The current user, for the suggest-owner asker fallback when Rovo
    // supplies no accountId in the payload context.
    return { ok: true, json: async () => ({ accountId: 'asker-1', displayName: 'Asker' }) };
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
  if (u.includes('key in (')) {
    // The blocker is never returned: invisible to the asker.
    return { ok: true, json: async () => ({ issues: [] }) };
  }
  if (u.includes('/remotelink')) return { ok: true, json: async () => [] };
  if (u.includes('parent = ')) return { ok: true, json: async () => ({ issues: [] }) };
  if (u.includes('search/jql')) {
    if (u.includes('assignee is EMPTY')) {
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
            edges: [{ node: { id: 'ari:cloud:identity::team/1', displayName: 'Team Pulse' } }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    };
  }
  if (t.includes('atlassianTeamMembers')) {
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianTeamMembers: {
            edges: twgMembers.map((m) => ({ node: { accountId: m.accountId, name: m.name } })),
            pageInfo: { hasNextPage: false, endCursor: null },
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
const fakeRoute = (strings, ...values) => strings.map((s, i) => s + (values[i] ?? '')).join('');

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
      assert.equal(r.incomplete, false);
      assert.match(r.headline, /^Suggested owner for MOBL-70: Bo — 3 open items, lowest current load on Team Pulse \(4 members checked\)\. Counts include only work items you can see\.$/);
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

  it('ties break deterministically by name', async () => {
    twgMembers = [
      { accountId: 'm-2', name: 'Bo' },
      { accountId: 'm-1', name: 'Ana' },
    ];
    twgCounts = { 'm-1': 5, 'm-2': 5 };
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion.name, 'Ana');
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

  it('nobody under the limit: no suggestion, lowest shown as over-limit context', async () => {
    // Default roster Ana 12, Bo 12 — both over the limit.
    const r = await ask('MOBL-70');
    assert.equal(r.suggestion, null);
    assert.match(r.headline, /Nobody on Team Pulse is under the 10 open-item limit\. Lowest current load is Ana with 12 open items \(over the limit\), so no suggestion\./);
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

  it('no team anywhere: no suggestion', async () => {
    twgNoTeams = true;
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.suggestion, null);
      assert.match(r.headline, /Could not find a team for Rae to suggest an owner from\./);
    } finally {
      twgNoTeams = false;
    }
  });

  it("falls back to the asker's team when the reporter has none", async () => {
    fourMembers();
    twgNoTeamsFor = new Set(['rep-1']);
    try {
      const r = await ask('MOBL-70');
      assert.equal(r.team, 'Team Pulse');
      assert.equal(r.suggestion.name, 'Bo');
    } finally {
      twgNoTeamsFor = new Set();
      resetMembers();
    }
  });

  it('reporter and asker are the same person: the reporter lookup finds their team', async () => {
    // Dec 8 live shape the old fallback test missed: the reporter and the
    // asker are the SAME accountId (Andre reported MOBL-70 and asked about
    // it), so the reporter-first lookup itself must return their team —
    // the fallback to a different id never comes into play.
    fourMembers();
    try {
      const r = await suggestOwner({ issueKey: 'MOBL-70', context: { accountId: 'rep-1' } });
      assert.equal(r.team, 'Team Pulse');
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
    assert.equal(diag.sameId, false);
    assert.equal(diag.reporterTeams, 0);
    assert.equal(diag.askerTeams, 0);
  });

  it('counts come from the same assignedWorkOpen() the overload path uses', async () => {
    // Same stubbed graph answers, two actions: the counts must agree,
    // or the suggestion and the overload answer would contradict each
    // other on the same live data.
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
});
