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
  if (u.includes('/issue/MOBL-1')) {
    return { ok: true, json: async () => blockingSelfIssue() };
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

// Fake Teamwork Graph: 12 open + 2 Done items per assignee; one team with
// two members. The assigned-work query can be switched to failing.
const fakeRequestTeamworkGraph = async (text) => {
  const t = String(text);
  if (t.includes('atlassianUserInTeams')) {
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
            edges: [
              { node: { accountId: 'm-1', name: 'Ana' } },
              { node: { accountId: 'm-2', name: 'Bo' } },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    };
  }
  if (t.includes('atlassianUserAssignedJiraWorkItems')) {
    if (twgAssignedWorkFails) {
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [
              ...Array.from({ length: 12 }, (_, i) => ({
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

const { riskiestIssues, blockingIssues, releaseVersion, teamOverload, scoreBatch } = await import('../src/actions.js');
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
