// ShipGuard scoring tests — pure Node, no Forge, no network.
// Run: npm test   (or: node --test test/)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scoreIssue, normalizeJiraIssue, bandFor } from '../src/scoring.js';

const NOW = new Date('2026-12-07T10:00:00+07:00');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

// A clean, shippable issue: owner, test plan, reviewer, fresh, no blockers.
const cleanIssue = () => ({
  key: 'SHIP-1',
  status: 'In Progress',
  issueType: 'Story',
  priority: 'Medium',
  assignee: { accountId: 'abc', displayName: 'Andi' },
  assigneeOpenCount: 3,
  testPlan: true,
  description: 'Adds checkout. Test plan: run the checkout suite.',
  reviewers: ['reviewer-1'],
  blockedBy: [],
  linkedConfluence: true,
  updated: daysAgo(1),
  lastCommentAt: daysAgo(1),
  subtasks: { total: 2, done: 2 },
});

describe('bandFor', () => {
  it('maps scores to GO / CAUTION / NO-GO', () => {
    assert.equal(bandFor(100), 'GO');
    assert.equal(bandFor(80), 'GO');
    assert.equal(bandFor(79), 'CAUTION');
    assert.equal(bandFor(50), 'CAUTION');
    assert.equal(bandFor(49), 'NO-GO');
    assert.equal(bandFor(0), 'NO-GO');
  });
});

describe('scoreIssue', () => {
  it('scores a clean issue 100 / GO with no reasons', () => {
    const r = scoreIssue(cleanIssue(), NOW);
    assert.equal(r.score, 100);
    assert.equal(r.verdict, 'GO');
    assert.deepEqual(r.reasons, []);
  });

  it('deducts 25 for no owner, landing in CAUTION', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: null }, NOW);
    assert.equal(r.score, 75);
    assert.equal(r.verdict, 'CAUTION');
    assert.match(r.reasons.join(' '), /No owner/);
  });

  it('deducts an extra 10 for high priority with no owner', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: null, priority: 'Highest' }, NOW);
    assert.equal(r.score, 65);
    assert.match(r.reasons.join(' '), /High priority with no owner/);
  });

  it('deducts 15 for a missing test plan', () => {
    const r = scoreIssue({ ...cleanIssue(), testPlan: false }, NOW);
    assert.equal(r.score, 85);
    assert.match(r.reasons.join(' '), /test plan/);
  });

  it('deducts 10 for no reviewer', () => {
    const r = scoreIssue({ ...cleanIssue(), reviewers: [] }, NOW);
    assert.equal(r.score, 90);
    assert.match(r.reasons.join(' '), /reviewer/);
  });

  it('deducts 20 per open blocker, capped at 30', () => {
    const one = scoreIssue({ ...cleanIssue(), blockedBy: ['SHIP-9'] }, NOW);
    assert.equal(one.score, 80);
    const two = scoreIssue({ ...cleanIssue(), blockedBy: ['SHIP-9', 'SHIP-10'] }, NOW);
    assert.equal(two.score, 70);
    assert.match(two.reasons.join(' '), /Blocked by 2 open/);
  });

  it('goes NO-GO when risks stack up', () => {
    const r = scoreIssue(
      { ...cleanIssue(), assignee: null, testPlan: false, reviewers: [], blockedBy: ['SHIP-9', 'SHIP-10'] },
      NOW
    );
    assert.equal(r.score, 20);
    assert.equal(r.verdict, 'NO-GO');
    assert.equal(r.reasons.length, 4);
  });

  it('clamps the score at 0', () => {
    const r = scoreIssue(
      { ...cleanIssue(), assignee: null, priority: 'Critical', testPlan: false, reviewers: [], blockedBy: ['A', 'B', 'C'], linkedConfluence: false, updated: daysAgo(60), subtasks: { total: 5, done: 0 } },
      NOW
    );
    assert.equal(r.score, 0);
    assert.equal(r.verdict, 'NO-GO');
  });

  it('returns 100 / GO for a Done issue regardless of missing signals', () => {
    const r = scoreIssue({ ...cleanIssue(), status: 'Done', assignee: null, testPlan: false }, NOW);
    assert.equal(r.score, 100);
    assert.equal(r.verdict, 'GO');
  });

  it('deducts for assignee overload bands', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 15 }, NOW).score, 90);
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 25 }, NOW).score, 85);
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 10 }, NOW).score, 100);
  });

  it('deducts for stale issues (14+ / 30+ days without update)', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(20), lastCommentAt: daysAgo(1) }, NOW).score, 90);
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(40), lastCommentAt: daysAgo(1) }, NOW).score, 85);
  });

  it('deducts 8 when an Epic/Story has no linked Confluence decision', () => {
    const r = scoreIssue({ ...cleanIssue(), linkedConfluence: false }, NOW);
    assert.equal(r.score, 92);
    assert.match(r.reasons.join(' '), /Confluence/);
  });

  it('deducts 5 when a release-tracked item has no fix version or due date', () => {
    const r = scoreIssue({ ...cleanIssue(), inRelease: true, fixVersions: [], dueDate: null }, NOW);
    assert.equal(r.score, 95);
  });
});

describe('normalizeJiraIssue', () => {
  it('maps a raw Jira REST issue to the normalized shape', () => {
    const raw = {
      key: 'SHIP-42',
      fields: {
        summary: 'Checkout fails on retry',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Story' },
        priority: { name: 'High' },
        assignee: { accountId: 'u1', displayName: 'Andi' },
        reporter: { accountId: 'u2', displayName: 'Budi' },
        labels: ['payments'],
        created: '2026-12-01T00:00:00.000+0700',
        updated: '2026-12-06T00:00:00.000+0700',
        duedate: null,
        fixVersions: [{ name: 'v2.4' }],
        subtasks: [
          { fields: { status: { name: 'Done' } } },
          { fields: { status: { name: 'In Progress' } } },
        ],
        issuelinks: [
          { type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-7' } },
          { type: { name: 'relates to' }, outwardIssue: { key: 'SHIP-8' } },
        ],
      },
    };
    const n = normalizeJiraIssue(raw);
    assert.equal(n.key, 'SHIP-42');
    assert.equal(n.status, 'In Progress');
    assert.equal(n.issueType, 'Story');
    assert.equal(n.priority, 'High');
    assert.equal(n.assignee.displayName, 'Andi');
    assert.deepEqual(n.blockedBy, ['SHIP-7']);
    assert.deepEqual(n.subtasks, { total: 2, done: 1 });
    assert.deepEqual(n.fixVersions, ['v2.4']);
  });

  it('tolerates a minimal / empty payload', () => {
    const n = normalizeJiraIssue({ key: 'X-1', fields: {} });
    assert.equal(n.key, 'X-1');
    assert.equal(n.assignee, null);
    assert.deepEqual(n.blockedBy, []);
    assert.deepEqual(n.subtasks, { total: 0, done: 0 });
  });
});
