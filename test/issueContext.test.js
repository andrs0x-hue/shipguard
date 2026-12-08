// ShipGuard issue-context badge tests — @forge/api is stubbed with
// node:test module mocks, so no network and no Forge runtime are needed.
// Run: npm test   (node --experimental-test-module-mocks --test ...)
//
// Round 7: the badge handler and the panel resolver make INDEPENDENT
// reads, so under partial failure they can show different confidence —
// and different scores when the assignee has more than 10 items. The
// badge must say so with a "?" instead of showing a clean-looking
// score built on missing data. These tests prove the "?" appears
// exactly when the badge's own read failed (unknown signals WITH a
// failed read), and never on a clean read.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-12-07T10:00:00+07:00');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

let twgAssignedWorkFails = false;

// MOBL-56 as seeded: In Progress, owned by Ana, test plan, fresh.
// Clean read: 100 - 10 (Ana has 12 open items, overloaded) = 90 GO.
// Failed assignee read: the overload signal is unknown, never a
// penalty, so the score is 100 GO — but disclosed as unverified.
const mobl56 = () => ({
  key: 'MOBL-56',
  self: 'https://api.atlassian.com/ex/jira/abc123/rest/api/3/issue/10001',
  fields: {
    summary: 'User Interface Revisions',
    assignee: { accountId: 'a-1', displayName: 'Ana', active: true },
    reporter: null,
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    issuetype: { name: 'Story' },
    priority: { name: 'Medium' },
    labels: [],
    description: 'Test plan: run the smoke suite.',
    created: daysAgo(2),
    updated: daysAgo(1),
    duedate: null,
    fixVersions: [{ name: 'v2.4' }],
    subtasks: [],
    issuelinks: [],
    resolution: null,
  },
});

const fakeRequestJira = async (url) => {
  const u = String(url);
  if (u.includes('serverInfo')) return { ok: true, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) };
  if (u.includes('/issue/MOBL-56')) return { ok: true, json: async () => mobl56() };
  return { ok: false, status: 404, json: async () => ({}) };
};

const fakeRequestTeamworkGraph = async (text) => {
  if (String(text).includes('atlassianUserAssignedJiraWorkItems')) {
    if (twgAssignedWorkFails) {
      return { status: 200, json: async () => ({ errors: [{ message: 'boom', extensions: { classification: 'ERROR' } }] }) };
    }
    return {
      status: 200,
      json: async () => ({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: Array.from({ length: 12 }, (_, i) => ({
              node: { key: `W-${i}`, summary: `work ${i}`, webUrl: `https://demo.atlassian.net/browse/W-${i}`, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
            })),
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

const { issueContextStatus } = await import('../src/issueContext.js');

const eventFor = (key) => ({ payload: { extension: { issue: { key } } } });

describe('issueContextStatus badge (round 7)', () => {
  it('a clean read shows the live score with no "?"', async () => {
    const r = await issueContextStatus(eventFor('MOBL-56'));
    assert.equal(r.status.value.label, '90 GO');
    assert.equal(r.status.value.type, 'success');
  });

  it('a failed assignee read shows the same score with a "?"', async () => {
    // The overload signal is unknown, so nothing deducts (100 GO) —
    // but the badge must not present that as a clean bill of health.
    twgAssignedWorkFails = true;
    try {
      const r = await issueContextStatus(eventFor('MOBL-56'));
      assert.equal(r.status.value.label, '100 GO?');
      assert.equal(r.status.value.type, 'success');
    } finally {
      twgAssignedWorkFails = false;
    }
  });

  it('an unreadable issue falls back to the neutral default lozenge', async () => {
    const r = await issueContextStatus(eventFor('NOPE-1'));
    assert.equal(r.status.value.label, 'ShipGuard');
    assert.equal(r.status.value.type, 'default');
  });

  it('no issue key falls back to the neutral default lozenge', async () => {
    const r = await issueContextStatus({});
    assert.equal(r.status.value.label, 'ShipGuard');
    assert.equal(r.status.value.type, 'default');
  });
});
