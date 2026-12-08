// ShipGuard enrichment tests — @forge/api is stubbed with node:test module
// mocks, so no network and no Forge runtime are needed.
// Run: npm test   (node --test test/ --experimental-test-module-mocks)
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-12-07T10:00:00+07:00');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

// Fake Jira REST answers, keyed by what the URL asks for. Blocker B-1 was
// updated 20 days ago (stale), B-2 yesterday (fresh). The stale-deps read
// pages: page 1 returns B-1 with a nextPageToken, page 2 returns B-2.
// A blocker the search never returns (e.g. B-9) is exercised by the
// unknown-blocker test below. The Epic E-1 has two child stories, one
// Done. The Epic has no Confluence remote link.
// Corroboration fixture (round 10): the Jira count behind
// `assignee = "<id>" AND statusCategory != Done`, maxResults=21 —
// jiraOpenCounts maps an accountId to the number of open items Jira
// returns (0 by default, so the graph count stands unless Jira says
// more); the fake honours maxResults, so a Jira count above the cap
// comes back as exactly 21 rows — "at least 21". jiraCheckFails fails
// every check with 500.
let jiraOpenCounts = {};
let jiraCheckFails = false;
const fakeRequestJira = async (url) => {
  const u = String(url);
  if (u.includes('parent = ')) {
    return {
      ok: true,
      json: async () => ({
        issues: [
          { key: 'E-1', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
          { key: 'E-2', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
        ],
      }),
    };
  }
  if (u.includes('key in (')) {
    if (u.includes('nextPageToken=')) {
      return {
        ok: true,
        json: async () => ({
          issues: [{ key: 'B-2', fields: { updated: daysAgo(1) } }],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        issues: [{ key: 'B-1', fields: { updated: daysAgo(20) } }],
        nextPageToken: 'tok-1',
      }),
    };
  }
  if (u.includes('/remotelink')) {
    return { ok: true, json: async () => [] };
  }
  if (u.includes('statusCategory != Done')) {
    if (jiraCheckFails) return { ok: false, status: 500, json: async () => ({}) };
    const m = u.match(/assignee = "([^"]+)"/);
    const maxResults = Number((u.match(/maxResults=(\d+)/) || [])[1] || 21);
    const n = Math.min(jiraOpenCounts[m?.[1]] ?? 0, maxResults);
    return { ok: true, json: async () => ({ issues: Array.from({ length: n }, (_, i) => ({ key: `J-${i}` })) }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// Fake Teamwork Graph: the assignee has 12 open items and 2 Done ones.
// statusCategory is present on every node, as the real query requests it.
// twgOpenCounts overrides the open count per accountId (default 12);
// twgFails fails every graph read with the live outage error (the
// fail-open guard test) — twg() retries transient errors, so the test
// takes a few seconds of backoff.
let twgCalls = 0;
let twgOpenCounts = {};
let twgFails = false;
const fakeRequestTeamworkGraph = async (text, variables) => {
  twgCalls += 1;
  if (twgFails) {
    return {
      status: 200,
      json: async () => ({ errors: [{ message: 'Permission checks are temporarily unavailable. Please retry after a short delay' }] }),
    };
  }
  const acct = String(variables?.userId || '').split('/').pop();
  const n = twgOpenCounts[acct] ?? 12;
  return {
    status: 200,
    json: async () => ({
    data: {
      atlassianUserAssignedJiraWorkItems: {
        edges: [
          ...Array.from({ length: n }, (_, i) => ({
            node: { key: `W-${i}`, summary: `work ${i}`, webUrl: `https://x/browse/W-${i}`, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
          })),
          ...Array.from({ length: 2 }, (_, i) => ({
            node: { key: `D-${i}`, summary: `done ${i}`, webUrl: `https://x/browse/D-${i}`, status: { name: 'Done', statusCategory: { key: 'done' } } },
          })),
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  }),
  };
};

const fakeApi = {
  asUser: () => ({ requestJira: fakeRequestJira, requestTeamworkGraph: fakeRequestTeamworkGraph }),
};
const fakeRoute = (strings, ...values) => strings.map((s, i) => s + (values[i] ?? '')).join('');

mock.module('@forge/api', { exports: { default: fakeApi, route: fakeRoute } });

const { enrichStaleDeps, enrichAndScore, assigneeOpenCount, openLoad } = await import('../src/enrich.js');
const { scoreIssue } = await import('../src/scoring.js');

describe('enrichStaleDeps', () => {
  it('marks a 20-day-unmoved blocker stale and a 1-day one fresh', async () => {
    const notes = [];
    const issues = [
      { key: 'A-1', blockedBy: [{ key: 'B-1', open: true }] },
      { key: 'A-2', blockedBy: [{ key: 'B-2', open: true }] },
    ];
    await enrichStaleDeps(issues, notes);
    assert.deepEqual(issues[0].staleDependencies, ['B-1']);
    assert.deepEqual(issues[1].staleDependencies, []);
    assert.deepEqual(notes, []);
  });

  it('leaves staleDependencies undefined when the issue has no open blockers', async () => {
    const notes = [];
    const issues = [{ key: 'A-1', blockedBy: [{ key: 'B-1', open: false }] }];
    await enrichStaleDeps(issues, notes);
    assert.equal(issues[0].staleDependencies, undefined);
  });

  it('a blocker the search never returns stays unknown, never fresh', async () => {
    const notes = [];
    // B-9 is never in the fake search response (invisible to the asker,
    // or cut off by paging): it must not read as "moved recently".
    const issues = [{ key: 'A-1', blockedBy: [{ key: 'B-9', open: true }] }];
    await enrichStaleDeps(issues, notes);
    assert.equal(issues[0].staleDependencies, undefined);
    assert.deepEqual(notes, []);
  });

  it('a returned stale blocker plus an unreturned one stays unknown', async () => {
    const notes = [];
    const issues = [{ key: 'A-1', blockedBy: [{ key: 'B-1', open: true }, { key: 'B-9', open: true }] }];
    await enrichStaleDeps(issues, notes);
    assert.equal(issues[0].staleDependencies, undefined);
  });

  it('scores stale blockers through the STALE_DEPENDENCY signal', async () => {
    const notes = [];
    const issue = {
      key: 'A-1', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
      priority: 'Medium', assignee: { accountId: 'a', displayName: 'A' }, testPlan: true,
      description: 'Test plan: run the suite', blockedBy: [{ key: 'B-1', open: true }], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    await enrichStaleDeps([issue], notes);
    const r = await enrichAndScore(issue, { notes, now: NOW });
    assert.equal(r.score, 60); // BLOCKED -20, STALE_DEPENDENCY -10, ASSIGNEE_OVERLOAD -10 (mocked 12 open)
    assert.match(r.reasons.join(' '), /Stale dependency: B-1/);
  });
});

describe('assigneeOpenCount', () => {
  it('counts only open items (12 of 14 assigned) via the mocked graph', async () => {
    const notes = [];
    const cache = new Map();
    assert.equal(await assigneeOpenCount('u-1', cache, notes), 12);
    // The cache holds the promise, not the value (round 4: cache the
    // promise so concurrent callers share one in-flight read). The
    // promise resolves to { count, failed } (Dec 8: the loader also
    // reports whether the read failed).
    assert.equal((await cache.get('u-1')).count, 12);
    assert.equal((await cache.get('u-1')).failed, false);
    assert.deepEqual(notes, []);
  });

  it('memoizes: a second call for the same assignee reads nothing', async () => {
    const cache = new Map([['u-1', Promise.resolve({ count: 12, failed: false })]]);
    assert.equal(await assigneeOpenCount('u-1', cache, []), 12);
  });

  it('concurrent calls for one assignee read the graph once (promise memo)', async () => {
    const notes = [];
    const cache = new Map();
    const before = twgCalls;
    const [a, b] = await Promise.all([
      assigneeOpenCount('u-race', cache, notes),
      assigneeOpenCount('u-race', cache, notes),
    ]);
    assert.equal(a, 12);
    assert.equal(b, 12);
    assert.equal(twgCalls - before, 1);
    assert.deepEqual(notes, []);
  });
});

describe('openLoad (round 10)', () => {
  // One definition of "open work" for the panel signal, team-overload
  // and suggest-owner alike: max(Teamwork Graph, Jira), capped at 21.
  const cleanIssue = (accountId) => ({
    key: 'A-3', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
    priority: 'Medium', assignee: { accountId, displayName: 'A' }, testPlan: true,
    description: 'Test plan: run it', blockedBy: [], updated: daysAgo(1),
    subtasks: { total: 0, done: 0 },
  });

  it('returns max of both sources: a graph 12 with Jira 15 reads 15', async () => {
    const cache = new Map();
    jiraOpenCounts = { 'u-1': 15 };
    try {
      const load = await openLoad('u-1', cache);
      assert.equal(load.count, 15);
      assert.equal(load.twgCount, 12);
      assert.equal(load.jiraCount, 15);
      assert.equal(load.corrected, true);
      assert.equal(load.lowerBound, false);
      assert.equal(load.failed, false);
      assert.equal(await assigneeOpenCount('u-1', cache, []), 15);
    } finally {
      jiraOpenCounts = {};
    }
  });

  it('a lower Jira count never lowers the graph count (max, fail toward higher load)', async () => {
    const cache = new Map();
    jiraOpenCounts = { 'u-1': 1 };
    try {
      const load = await openLoad('u-1', cache);
      assert.equal(load.count, 12);
      assert.equal(load.corrected, false);
      assert.equal(load.jiraCount, 1);
    } finally {
      jiraOpenCounts = {};
    }
  });

  it('cap 21: Jira 20 is exact, Jira 25 is "at least 21" — both bands decidable', async () => {
    // 20 decides the overloaded band (11–20, -10); 21 at the cap
    // decides the severely-overloaded band (21+, -15). Never an
    // exact count at the cap.
    const cacheA = new Map();
    const cacheB = new Map();
    jiraOpenCounts = { 'u-20': 20, 'u-25': 25 };
    try {
      const a = await openLoad('u-20', cacheA);
      assert.equal(a.count, 20);
      assert.equal(a.lowerBound, false);
      const b = await openLoad('u-25', cacheB);
      assert.equal(b.count, 21);
      assert.equal(b.lowerBound, true);
      assert.equal(b.corrected, true);
    } finally {
      jiraOpenCounts = {};
    }
  });

  it('a graph-light but Jira-heavy assignee now triggers the overload deduction in the panel signal', async () => {
    // Round 10, live shape: the graph said 3, Jira sees 15 — the
    // panel used to score 100 (no deduction on a graph-only 3) while
    // suggest-owner showed 15 for the same person. Now the score
    // reads 90 (-10, 11–20 band) from the same openLoad().
    twgOpenCounts = { a: 3 };
    jiraOpenCounts = { a: 15 };
    try {
      const r = await enrichAndScore(cleanIssue('a'), { notes: [], now: NOW });
      assert.equal(r.score, 90);
      assert.match(r.reasons.join(' '), /Assignee has 11-20 open items/);
    } finally {
      twgOpenCounts = {};
      jiraOpenCounts = {};
    }
  });

  it('a Jira count above 20 pushes the deduction to the severe band', async () => {
    // Same shape, Jira 25: capped at 21, "at least 21" — the 21+
    // band (-15) is decidable, so the score reads 85, not 90.
    twgOpenCounts = { a: 3 };
    jiraOpenCounts = { a: 25 };
    try {
      const r = await enrichAndScore(cleanIssue('a'), { notes: [], now: NOW });
      assert.equal(r.score, 85);
      assert.match(r.reasons.join(' '), /Assignee has 21\+ open items/);
    } finally {
      twgOpenCounts = {};
      jiraOpenCounts = {};
    }
  });

  it('a failed graph read is unknown, never rescued by the Jira check', async () => {
    // Round 7 fail-open guard, kept by openLoad: when the graph
    // fails, the count is null and the Jira check does NOT run — a
    // graph outage must not silently become a Jira-only count.
    const notes = [];
    const cache = new Map();
    twgFails = true;
    try {
      const load = await openLoad('u-1', cache);
      assert.equal(load.count, null);
      assert.equal(load.failed, true);
      assert.equal(await assigneeOpenCount('u-1', cache, notes), null);
      assert.match(notes.join(' '), /assignee workload could not be read/);
    } finally {
      twgFails = false;
    }
  });

  it('a failed Jira check keeps the graph count and flags it unverified', async () => {
    // The graph count stands (the member stays readable on it), but
    // checkFailed says it may under-report — the caller discloses
    // that, never a guess.
    const cache = new Map();
    jiraCheckFails = true;
    try {
      const load = await openLoad('u-1', cache);
      assert.equal(load.count, 12);
      assert.equal(load.checkFailed, true);
      assert.equal(load.failed, false);
      assert.equal(await assigneeOpenCount('u-1', cache, []), 12);
    } finally {
      jiraCheckFails = false;
    }
  });
});

describe('enrichAndScore (Epic)', () => {
  it('counts Epic children via parent = KEY and scores their progress', async () => {
    const notes = [];
    const epic = {
      key: 'EP-1', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Epic',
      priority: 'Medium', assignee: { accountId: 'a', displayName: 'A' }, testPlan: true,
      description: 'epic', blockedBy: [], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    const r = await enrichAndScore(epic, { notes, now: NOW });
    // 2 children, 1 done: SUBTASKS fires -5; Confluence link missing -8;
    // mocked assignee load is 12 open items, so ASSIGNEE_OVERLOAD fires -10.
    assert.deepEqual(epic.subtasks, { total: 2, done: 1 });
    assert.equal(epic.linkedConfluence, false);
    assert.equal(r.score, 77);
    assert.match(r.reasons.join(' '), /Sub-tasks still open/);
  });

  it('a deactivated assignee counts as unowned end to end', async () => {
    const notes = [];
    const issue = {
      key: 'A-9', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
      priority: 'High', assignee: { accountId: 'gone', displayName: 'Gone', active: false },
      testPlan: true, description: 'x', blockedBy: [], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    const r = await enrichAndScore(issue, { notes, now: NOW });
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
  });
});

describe('enrichAndScore (no network paths)', () => {
  it('scores a clean unassigned-free issue without any API call', async () => {
    const notes = [];
    const issue = {
      key: 'A-3', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
      priority: 'Medium', assignee: { accountId: 'a', displayName: 'A' }, testPlan: true,
      description: 'Test plan: run it', blockedBy: [], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    const r = await enrichAndScore(issue, { notes, now: NOW });
    // Mocked assignee load is 12 open items, so ASSIGNEE_OVERLOAD fires -10.
    assert.equal(r.score, 90);
    assert.equal(scoreIssue(issue, NOW).score, 90);
  });
});

describe('enrichAndScore (testPlan unknown, round 5)', () => {
  it('a missing description leaves testPlan unknown, never "no test plan"', async () => {
    const notes = [];
    const issue = {
      key: 'A-5', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
      priority: 'Medium', assignee: null, testPlan: undefined,
      description: undefined, labels: [], blockedBy: [], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    const r = await enrichAndScore(issue, { notes, now: NOW });
    assert.equal(issue.testPlan, undefined);
    // NO_TEST_PLAN is unknown (not fired): only NO_OWNER fires (-25),
    // so 75 CAUTION — the old code wrote testPlan = false here and
    // scored 60.
    assert.equal(r.score, 75);
    assert.equal(r.verdict, 'CAUTION');
    assert.ok(r.details.some((d) => d.code === 'NO_TEST_PLAN' && d.state === 'unknown'));
    assert.doesNotMatch(r.reasons.join(' '), /No test plan/);
  });

  it('a test-plan label proves the plan even without a description', async () => {
    const notes = [];
    const issue = {
      key: 'A-6', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story',
      priority: 'Medium', assignee: { accountId: 'a', displayName: 'A' }, testPlan: undefined,
      description: undefined, labels: ['test-plan'], blockedBy: [], updated: daysAgo(1),
      subtasks: { total: 0, done: 0 },
    };
    const r = await enrichAndScore(issue, { notes, now: NOW });
    assert.equal(issue.testPlan, true);
    // Mocked assignee load is 12 open items, so ASSIGNEE_OVERLOAD fires -10.
    assert.equal(r.score, 90);
    assert.ok(r.details.some((d) => d.code === 'NO_TEST_PLAN' && d.state === 'clear'));
  });
});
