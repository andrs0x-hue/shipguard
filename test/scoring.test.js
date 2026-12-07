// ShipGuard scoring tests — pure Node, no Forge, no network.
// Run: npm test   (or: node --test test/)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scoreIssue, normalizeJiraIssue, bandFor, blockersOf, isClosedNotShipped } from '../src/scoring.js';

const NOW = new Date('2026-12-07T10:00:00+07:00');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

// A clean, shippable issue: owner, test plan, fresh, no blockers. Status
// In Progress, so no To Do cap applies.
const cleanIssue = () => ({
  key: 'SHIP-1',
  status: 'In Progress',
  statusCategory: 'indeterminate',
  issueType: 'Story',
  priority: 'Medium',
  assignee: { accountId: 'abc', displayName: 'Andi' },
  assigneeOpenCount: 3,
  testPlan: true,
  description: 'Adds checkout. Test plan: run the checkout suite.',
  blockedBy: [],
  updated: daysAgo(1),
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
    assert.equal(r.rawScore, 100);
    assert.equal(r.verdict, 'GO');
    assert.deepEqual(r.reasons, []);
    assert.equal(r.evaluated, 6); // owner, test plan, blockers, overload, staleness, subtasks
    assert.equal(r.applicable, 6); // high-priority-no-owner, stale-deps, Confluence do not apply here
    assert.equal(r.confidence, '6 of 6 applicable signals evaluated');
  });

  it('deducts 25 for no owner, landing in CAUTION', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: null }, NOW);
    assert.equal(r.score, 75);
    assert.equal(r.verdict, 'CAUTION');
    assert.match(r.reasons.join(' '), /No owner/);
  });

  it('caps an unowned high-priority item at 49 / NO-GO', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: null, priority: 'Highest' }, NOW);
    assert.equal(r.rawScore, 65);
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
    assert.match(r.reasons.join(' '), /Capped at 49: unowned high-priority item/);
  });

  it('deducts 15 for a missing test plan', () => {
    const r = scoreIssue({ ...cleanIssue(), testPlan: false }, NOW);
    assert.equal(r.score, 85);
    assert.match(r.reasons.join(' '), /test plan/);
  });

  it('caps one open blocker at 79, two open blockers at 70', () => {
    const one = scoreIssue({ ...cleanIssue(), blockedBy: [{ key: 'SHIP-9', open: true }] }, NOW);
    assert.equal(one.rawScore, 80);
    assert.equal(one.score, 79);
    assert.equal(one.verdict, 'CAUTION');
    assert.match(one.reasons.join(' '), /Capped at 79: blocked by an open work item/);
    const two = scoreIssue({ ...cleanIssue(), blockedBy: [{ key: 'SHIP-9', open: true }, { key: 'SHIP-10', open: true }] }, NOW);
    assert.equal(two.score, 70);
    assert.match(two.reasons.join(' '), /Blocked by 2 open/);
  });

  it('does not penalize blockers that are Done', () => {
    const r = scoreIssue({ ...cleanIssue(), blockedBy: [{ key: 'SHIP-9', open: false }] }, NOW);
    assert.equal(r.score, 100);
    assert.deepEqual(r.reasons, []);
  });

  it('caps untouched work (To Do) at 79', () => {
    const r = scoreIssue({ ...cleanIssue(), status: 'To Do', statusCategory: 'new' }, NOW);
    assert.equal(r.rawScore, 100);
    assert.equal(r.score, 79);
    assert.equal(r.verdict, 'CAUTION');
    assert.match(r.reasons.join(' '), /Capped at 79: work has not started/);
  });

  it('goes NO-GO when risks stack up', () => {
    const r = scoreIssue(
      { ...cleanIssue(), assignee: null, testPlan: false, blockedBy: [{ key: 'SHIP-9', open: true }, { key: 'SHIP-10', open: true }] },
      NOW
    );
    assert.equal(r.score, 30);
    assert.equal(r.verdict, 'NO-GO');
    assert.equal(r.reasons.length, 3);
  });

  it('clamps the score at 0', () => {
    const r = scoreIssue(
      { ...cleanIssue(), assignee: null, priority: 'Critical', testPlan: false, blockedBy: [{ key: 'A', open: true }, { key: 'B', open: true }, { key: 'C', open: true }], updated: daysAgo(60), subtasks: { total: 5, done: 0 } },
      NOW
    );
    assert.equal(r.score, 0);
    assert.equal(r.verdict, 'NO-GO');
  });

  it('returns 100 / GO for a Done issue regardless of missing signals', () => {
    const r = scoreIssue({ ...cleanIssue(), status: 'Done', statusCategory: 'done', assignee: null, testPlan: false }, NOW);
    assert.equal(r.score, 100);
    assert.equal(r.verdict, 'GO');
  });

  it('returns 100 / GO for Done by status category even with an unfamiliar status name', () => {
    const r = scoreIssue({ ...cleanIssue(), status: 'Finished-ish', statusCategory: 'done', assignee: null }, NOW);
    assert.equal(r.score, 100);
    assert.equal(r.verdict, 'GO');
  });

  it('deducts for assignee overload bands', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 15 }, NOW).score, 90);
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 25 }, NOW).score, 85);
    assert.equal(scoreIssue({ ...cleanIssue(), assigneeOpenCount: 10 }, NOW).score, 100);
  });

  it('deducts for stale issues (14+ / 30+ days without update)', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(20) }, NOW).score, 90);
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(40) }, NOW).score, 85);
  });

  it('applies the 14+ / 30+ thresholds inclusively at the boundary', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(14) }, NOW).score, 90);
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(30) }, NOW).score, 85);
    assert.equal(scoreIssue({ ...cleanIssue(), updated: daysAgo(13) }, NOW).score, 100);
  });

  it('deducts 8 when an Epic has no linked Confluence decision', () => {
    const r = scoreIssue({ ...cleanIssue(), issueType: 'Epic', linkedConfluence: false }, NOW);
    assert.equal(r.score, 92);
    assert.match(r.reasons.join(' '), /Confluence/);
  });

  it('does not penalize a Story for a missing Confluence link', () => {
    const r = scoreIssue({ ...cleanIssue(), linkedConfluence: false }, NOW);
    assert.equal(r.score, 100);
  });

  it('sorts reasons most expensive first', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: null, testPlan: false }, NOW);
    assert.deepEqual(r.reasons, ['No owner — nobody is accountable for shipping this (-25)', 'No test plan — no evidence this was verified (-15)']);
  });

  it('counts unknown data as unevaluated, not as safe', () => {
    // No assignee count, no updated date, no test-plan info at all: only the
    // owner signal can be evaluated.
    const r = scoreIssue({ key: 'X-1', status: 'In Progress', assignee: { accountId: 'a' } }, NOW);
    assert.equal(r.evaluated, 1);
    assert.equal(r.applicable, 6); // test plan, blockers, workload, staleness, subtasks unknown
    assert.equal(r.confidence, '1 of 6 applicable signals evaluated');
    assert.equal(r.score, 100); // nothing fired — but confidence says why
  });
});

describe('normalizeJiraIssue', () => {
  it('maps a raw Jira REST issue to the normalized shape', () => {
    const raw = {
      key: 'SHIP-42',
      self: 'https://andrs0x.atlassian.net/rest/api/3/issue/10042',
      fields: {
        summary: 'Checkout fails on retry',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Story' },
        priority: { name: 'High' },
        assignee: { accountId: 'u1', displayName: 'Andi' },
        reporter: { accountId: 'u2', displayName: 'Budi' },
        labels: ['payments'],
        description: 'Checkout fails on retry. Test plan: retry checkout 3 times.',
        created: '2026-12-01T00:00:00.000+0700',
        updated: '2026-12-06T00:00:00.000+0700',
        duedate: null,
        fixVersions: [{ name: 'v2.4' }],
        subtasks: [
          { fields: { status: { name: 'Done' } } },
          { fields: { status: { name: 'In Progress' } } },
        ],
        issuelinks: [
          { type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-7', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } } },
          { type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-9', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } },
          { type: { name: 'relates to' }, outwardIssue: { key: 'SHIP-8' } },
        ],
      },
    };
    const n = normalizeJiraIssue(raw);
    assert.equal(n.key, 'SHIP-42');
    assert.equal(n.status, 'In Progress');
    assert.equal(n.statusCategory, 'indeterminate');
    assert.equal(n.issueType, 'Story');
    assert.equal(n.priority, 'High');
    assert.equal(n.assignee.displayName, 'Andi');
    assert.equal(n.webUrl, 'https://andrs0x.atlassian.net/browse/SHIP-42');
    assert.deepEqual(n.blockedBy, [
      { key: 'SHIP-7', open: false },
      { key: 'SHIP-9', open: true },
    ]);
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

  it('a null description normalizes to "" (a read of nothing), an absent key stays undefined (unknown)', () => {
    // Dec 8: null / empty means "read it, there is nothing there" — the
    // strongest evidence of no test plan — so NO_TEST_PLAN fires. Only a
    // key absent from the payload is "couldn't read it" (unknown).
    const nul = normalizeJiraIssue({ key: 'X-1', fields: { description: null } });
    assert.equal(nul.description, '');
    const absent = normalizeJiraIssue({ key: 'X-1', fields: {} });
    assert.equal(absent.description, undefined);
    const emptyAdf = normalizeJiraIssue({ key: 'X-1', fields: { description: { content: [] } } });
    assert.equal(emptyAdf.description, '');
    const emptyDoc = normalizeJiraIssue({ key: 'X-1', fields: { description: { content: [{ type: 'paragraph', content: [] }] } } });
    assert.equal(emptyDoc.description, '');
  });

  it('treats a blocker with no visible status as open', () => {
    assert.deepEqual(blockersOf([{ type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-9' } }]), [
      { key: 'SHIP-9', open: true },
    ]);
  });
});

describe('golden: raw JSON -> normalize -> score', () => {
  it('scores SHIP-42 exactly: 75 / CAUTION (one open blocker, one sub-task open)', () => {
    const raw = {
      key: 'SHIP-42',
      self: 'https://andrs0x.atlassian.net/rest/api/3/issue/10042',
      fields: {
        summary: 'Checkout fails on retry',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Story' },
        priority: { name: 'High' },
        assignee: { accountId: 'u1', displayName: 'Andi' },
        reporter: { accountId: 'u2', displayName: 'Budi' },
        labels: ['payments'],
        description: 'Checkout fails on retry. Test plan: retry checkout 3 times.',
        created: '2026-12-01T00:00:00.000+0700',
        updated: '2026-12-06T00:00:00.000+0700',
        duedate: null,
        fixVersions: [{ name: 'v2.4' }],
        subtasks: [
          { fields: { status: { name: 'Done' } } },
          { fields: { status: { name: 'In Progress' } } },
        ],
        issuelinks: [
          { type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-7', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } } },
          { type: { name: 'blocks' }, inwardIssue: { key: 'SHIP-9', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } },
        ],
      },
    };
    const r = scoreIssue(normalizeJiraIssue(raw), NOW);
    assert.equal(r.rawScore, 75);
    assert.equal(r.score, 75);
    assert.equal(r.verdict, 'CAUTION');
    assert.deepEqual(r.reasons, [
      'Blocked by 1 open work item (SHIP-9) (-20)',
      'Sub-tasks still open (-5)',
    ]);
    assert.equal(r.evaluated, 5); // owner, test plan, blocker, staleness, subtasks
    assert.equal(r.applicable, 7); // + stale-deps and assignee load unknown (not enriched in this test)
    assert.equal(r.confidence, '5 of 7 applicable signals evaluated');
  });

  it('KAN-4 (To Do, assigned, test plan) is 79 / CAUTION after the To Do cap — not 100', () => {
    const raw = {
      key: 'KAN-4',
      self: 'https://andrs0x.atlassian.net/rest/api/3/issue/10004',
      fields: {
        summary: 'Demo GO checkout flow',
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        issuetype: { name: 'Task' },
        priority: { name: 'Medium' },
        assignee: { accountId: 'u-andre', displayName: 'Andre Andrs' },
        reporter: { accountId: 'u-andre', displayName: 'Andre Andrs' },
        labels: [],
        description: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Checkout flow. Test plan: run the checkout suite on staging.' }] }] },
        created: '2026-12-07T00:00:00.000+0700',
        updated: daysAgo(1),
        duedate: null,
        fixVersions: [],
        subtasks: [],
        issuelinks: [],
      },
    };
    const n = normalizeJiraIssue(raw);
    assert.equal(n.webUrl, 'https://andrs0x.atlassian.net/browse/KAN-4');
    const r = scoreIssue(n, NOW);
    assert.equal(r.rawScore, 100);
    assert.equal(r.score, 79);
    assert.equal(r.verdict, 'CAUTION');
    assert.deepEqual(r.reasons, ['Capped at 79: work has not started (To Do) (100 → 79)']);
    assert.equal(r.evaluated, 5); // owner, test plan, blockers, staleness, subtasks
    assert.equal(r.applicable, 6); // + assignee load unknown (not enriched in this test)
    assert.equal(r.confidence, '5 of 6 applicable signals evaluated');
  });

  it('KAN-8 (unassigned, High, no test plan) is 49 / NO-GO after the unowned-high cap', () => {
    const raw = {
      key: 'KAN-8',
      self: 'https://andrs0x.atlassian.net/rest/api/3/issue/10008',
      fields: {
        summary: 'Demo NO-GO unassigned billing migration',
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        issuetype: { name: 'Task' },
        priority: { name: 'High' },
        assignee: null,
        reporter: { accountId: 'u-andre', displayName: 'Andre Andrs' },
        labels: [],
        description: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Migrate billing to the new provider.' }] }] },
        created: '2026-12-07T00:00:00.000+0700',
        updated: daysAgo(1),
        duedate: null,
        fixVersions: [],
        subtasks: [],
        issuelinks: [],
      },
    };
    const r = scoreIssue(normalizeJiraIssue(raw), NOW);
    assert.equal(r.rawScore, 50);
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons, [
      'No owner — nobody is accountable for shipping this (-25)',
      'No test plan — no evidence this was verified (-15)',
      'High priority with no owner — risk is unowned (-10)',
      'Capped at 49: unowned high-priority item (50 → 49)',
    ]);
    assert.equal(r.evaluated, 6);
    assert.equal(r.applicable, 6);
    assert.equal(r.confidence, '6 of 6 applicable signals evaluated');
  });
});

describe('invariants', () => {
  it('verdict always equals bandFor(score); score stays in 0-100; rawScore >= score; Done is always 100', () => {
    const assignees = [null, { accountId: 'a', displayName: 'Andi' }];
    const priorities = ['Medium', 'High'];
    const testPlans = [true, false];
    const blockedBys = [[], [{ key: 'X', open: true }], [{ key: 'X', open: false }]];
    const updateds = [daysAgo(1), daysAgo(20), daysAgo(40)];
    const statuses = [
      { status: 'In Progress', statusCategory: 'indeterminate' },
      { status: 'To Do', statusCategory: 'new' },
      { status: 'Done', statusCategory: 'done' },
    ];
    for (const assignee of assignees) {
      for (const priority of priorities) {
        for (const testPlan of testPlans) {
          for (const blockedBy of blockedBys) {
            for (const updated of updateds) {
              for (const st of statuses) {
                const r = scoreIssue(
                  { ...cleanIssue(), assignee, priority, testPlan, blockedBy, updated, ...st },
                  NOW
                );
                assert.equal(r.verdict, bandFor(r.score), JSON.stringify({ assignee, priority, testPlan, blockedBy, updated, st, r }));
                assert.ok(r.score >= 0 && r.score <= 100);
                assert.ok(r.rawScore >= r.score);
                if (st.status === 'Done') assert.equal(r.score, 100);
              }
            }
          }
        }
      }
    }
  });

  it('adding a risk never raises the score', () => {
    const base = cleanIssue();
    const baseScore = scoreIssue(base, NOW).score;
    const risks = [
      { assignee: null },
      { testPlan: false },
      { blockedBy: [{ key: 'X', open: true }] },
      { updated: daysAgo(40) },
      { assigneeOpenCount: 25 },
      { subtasks: { total: 5, done: 0 } },
      { status: 'To Do', statusCategory: 'new' },
    ];
    for (const risk of risks) {
      const one = scoreIssue({ ...base, ...risk }, NOW).score;
      assert.ok(one <= baseScore, `risk ${JSON.stringify(risk)} raised the score ${baseScore} -> ${one}`);
      // Stacking a second risk on top never raises it again.
      for (const risk2 of risks) {
        const two = scoreIssue({ ...base, ...risk, ...risk2 }, NOW).score;
        assert.ok(two <= one, `risks ${JSON.stringify(risk)} + ${JSON.stringify(risk2)} raised ${one} -> ${two}`);
      }
    }
  });
});

import { isDoneStatus, TEST_PLAN_RE } from '../src/scoring.js';

describe('round-3 regressions', () => {
  it('isDoneStatus: category wins when present, name is only a fallback', () => {
    assert.equal(isDoneStatus('Done', 'indeterminate'), false);
    assert.equal(isDoneStatus('Released', 'done'), true);
    assert.equal(isDoneStatus('Done', null), true);
    assert.equal(isDoneStatus('Backlog', null), false);
  });

  it('an In Progress item named "Done" is NOT treated as shipped', () => {
    const r = scoreIssue({ ...cleanIssue(), status: 'Done', statusCategory: 'indeterminate', assignee: null, priority: 'High', testPlan: false }, NOW);
    assert.equal(r.verdict, 'NO-GO');
  });

  it('test-plan regex needs whole words', () => {
    assert.equal(TEST_PLAN_RE.test('Follow the latest plan from product'), false);
    assert.equal(TEST_PLAN_RE.test('contest planning'), false);
    assert.equal(TEST_PLAN_RE.test('Test plan: run the suite'), true);
    assert.equal(TEST_PLAN_RE.test('test-plan'), true);
  });

  it('only-Done blockers: stale-dependency is not applicable, confidence stays complete', () => {
    const r = scoreIssue({ ...cleanIssue(), blockedBy: [{ key: 'B', open: false }] }, NOW);
    assert.equal(r.evaluated, r.applicable);
  });

  it('ADF bullet-list test plan is visible to the regex', () => {
    const adf = { content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test plan: run the suite' }] }] }] }] };
    const n = normalizeJiraIssue({ key: 'P-4', fields: { description: adf } });
    assert.equal(TEST_PLAN_RE.test(n.description), true);
  });

  it('Epics and Sub-tasks are not penalised for a missing test plan', () => {
    assert.equal(scoreIssue({ ...cleanIssue(), issueType: 'Epic', linkedConfluence: true, testPlan: false }, NOW).score, 100);
    assert.equal(scoreIssue({ ...cleanIssue(), issueType: 'Sub-task', testPlan: false }, NOW).score, 100);
  });
});

describe('stale-dependency signal', () => {
  const withBlocker = (staleDependencies) => ({
    ...cleanIssue(),
    blockedBy: [{ key: 'B-1', open: true }],
    staleDependencies,
  });

  it('fires -10 when a blocker has not moved in 14+ days', () => {
    const r = scoreIssue(withBlocker(['B-1']), NOW);
    const d = r.details.find((x) => x.code === 'STALE_DEPENDENCY');
    assert.equal(d.state, 'fired');
    assert.equal(d.points, 10);
    assert.match(d.label, /B-1/);
  });

  it('is clear when blockers exist and all moved recently', () => {
    const r = scoreIssue(withBlocker([]), NOW);
    const d = r.details.find((x) => x.code === 'STALE_DEPENDENCY');
    assert.equal(d.state, 'clear');
    assert.equal(d.points, 0);
  });

  it('is unknown (no penalty, lower confidence) when the freshness read never ran', () => {
    const r = scoreIssue(withBlocker(undefined), NOW);
    const d = r.details.find((x) => x.code === 'STALE_DEPENDENCY');
    assert.equal(d.state, 'unknown');
    assert.equal(d.points, 0);
    assert.ok(r.applicable > r.evaluated);
  });

  it('does not apply when there are no blockers at all', () => {
    const r = scoreIssue(cleanIssue(), NOW);
    assert.equal(r.details.find((x) => x.code === 'STALE_DEPENDENCY'), undefined);
  });
});

describe('deactivated assignees and resolutions', () => {
  it('a deactivated assignee counts as unowned', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: { accountId: 'gone', displayName: 'Gone', active: false }, priority: 'High' }, NOW);
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
    assert.match(r.reasons.join(' '), /No owner/);
  });

  it('a deactivated assignee on a Medium item still loses the 25 owner points', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: { accountId: 'gone', displayName: 'Gone', active: false } }, NOW);
    assert.equal(r.score, 75);
    assert.equal(r.verdict, 'CAUTION');
  });

  it('an explicitly active assignee still counts as an owner', () => {
    const r = scoreIssue({ ...cleanIssue(), assignee: { accountId: 'a', displayName: 'A', active: true } }, NOW);
    assert.equal(r.score, 100);
  });

  it('normalize keeps assignee.active and the resolution name', () => {
    const raw = {
      key: 'P-9',
      fields: {
        status: { name: 'Done', statusCategory: { key: 'done' } },
        resolution: { name: "Won't Do" },
        assignee: { accountId: 'gone', displayName: 'Gone', active: false },
      },
    };
    const n = normalizeJiraIssue(raw);
    assert.equal(n.assignee.active, false);
    assert.equal(n.resolution, "Won't Do");
  });
});

describe('policy invariants (semantic, not circular)', () => {
  const open = [{ key: 'X', open: true }];
  const combos = [];
  for (const assignee of [null, { accountId: 'a', displayName: 'A' }])
    for (const priority of ['Low', 'High', 'Critical'])
      for (const testPlan of [true, false])
        for (const blockedBy of [[], open, [{ key: 'X', open: false }]])
          for (const st of [{ status: 'To Do', statusCategory: 'new' }, { status: 'In Progress', statusCategory: 'indeterminate' }, { status: 'Done', statusCategory: 'done' }])
            for (const updated of [daysAgo(1), daysAgo(45)])
              for (const assigneeOpenCount of [3, 15, 25])
                for (const subtasks of [{ total: 0, done: 0 }, { total: 4, done: 0 }])
                  combos.push({ ...cleanIssue(), assignee, priority, testPlan, blockedBy, updated, assigneeOpenCount, subtasks, ...st });

  it('unowned high-priority open work is always NO-GO', () => {
    for (const c of combos) {
      if (c.statusCategory === 'done' || c.assignee || c.priority === 'Low') continue;
      assert.ok(scoreIssue(c, NOW).score <= 49, JSON.stringify(c));
    }
  });

  it('an open blocker is never GO; To Do is never GO', () => {
    for (const c of combos) {
      if (c.statusCategory === 'done') continue;
      const r = scoreIssue(c, NOW);
      if (c.blockedBy.some((b) => b.open)) assert.ok(r.score <= 79, JSON.stringify(c));
      if (c.statusCategory === 'new') assert.ok(r.score <= 79, JSON.stringify(c));
    }
  });

  it('listed reasons reconcile with the score', () => {
    for (const c of combos) {
      const r = scoreIssue(c, NOW);
      if (c.statusCategory === 'done') continue;
      const sum = r.details.filter((d) => d.state === 'fired' || d.state === 'capped').reduce((a, d) => a + d.points, 0);
      assert.equal(r.score, Math.max(0, 100 - sum), JSON.stringify(c));
    }
  });
});

describe('isClosedNotShipped', () => {
  it('recognizes every closed-without-shipping resolution', () => {
    for (const r of ["Won't Do", 'Duplicate', "Won't Fix", 'Cannot Reproduce', 'Declined', 'Rejected']) {
      assert.equal(isClosedNotShipped(r), true, r);
    }
  });

  it('normalizes curly apostrophes and case', () => {
    assert.equal(isClosedNotShipped('Won\u2019t Fix'), true);
    assert.equal(isClosedNotShipped('CANNOT REPRODUCE'), true);
    assert.equal(isClosedNotShipped('duplicate'), true);
  });

  it('does not match shipped or empty resolutions', () => {
    for (const r of ['Done', 'Fixed', 'Released', '', null, undefined]) {
      assert.equal(isClosedNotShipped(r), false, String(r));
    }
  });
});

// Round-5 follow-up (MOBL-56, 7 Dec 2026): the release scan scored MOBL-56
// 57 CAUTION while the panel / single-issue agent scored the same issue
// 100 GO. The three callers (Rovo actions, issue-panel resolver,
// issueContext badge) request slightly different field lists, so this
// suite pins the "panel and agent can never disagree" claim: the same raw
// payload, restricted to each caller's field list, must normalize and
// score identically. It proves same-input parity only — the live
// enrichment reads (TWG assignee load, remote links, blocker freshness)
// still run at different times per path and can differ between two runs.
describe('caller field-list parity (MOBL-56)', () => {
  // One raw payload carrying every field any caller asks for.
  const rawFull = () => ({
    key: 'MOBL-56',
    self: 'https://andrs0x.atlassian.net/rest/api/3/issue/10056',
    fields: {
      summary: 'Ship the mobile release',
      assignee: { accountId: 'abc', displayName: 'Andre Andrs', active: true },
      reporter: { accountId: 'def', displayName: 'Andre Andrs' },
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      issuetype: { name: 'Task' },
      priority: { name: 'High' },
      labels: ['shipguard-demo'],
      description: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test plan: run the suite.' }] }] },
      created: daysAgo(5),
      updated: daysAgo(1),
      duedate: null,
      fixVersions: [{ name: 'v2.4' }],
      subtasks: [],
      issuelinks: [],
      resolution: null,
    },
  });

  // The field lists each caller actually requests (see src/actions.js
  // FULL_FIELDS, src/resolvers/index.js, src/issueContext.js FIELDS).
  // Only `resolution` differs: the panel resolver does not ask for it.
  const FIELD_LISTS = {
    actions: ['summary', 'assignee', 'reporter', 'status', 'issuetype', 'priority', 'labels', 'description', 'created', 'updated', 'duedate', 'fixVersions', 'subtasks', 'issuelinks', 'resolution'],
    panelResolver: ['summary', 'assignee', 'reporter', 'status', 'issuetype', 'priority', 'labels', 'description', 'created', 'updated', 'duedate', 'fixVersions', 'subtasks', 'issuelinks'],
    issueContext: ['summary', 'assignee', 'reporter', 'status', 'issuetype', 'priority', 'labels', 'description', 'created', 'updated', 'duedate', 'fixVersions', 'subtasks', 'issuelinks', 'resolution'],
  };

  const restrict = (raw, fields) => {
    const copy = JSON.parse(JSON.stringify(raw));
    for (const k of Object.keys(copy.fields)) if (!fields.includes(k)) delete copy.fields[k];
    return copy;
  };

  // Same enrichment answers for every path, as the shared enrichAndScore
  // would produce from the same live data.
  const enrichLikeLive = (n) => {
    n.testPlan = true;
    n.assigneeOpenCount = 5;
    n.staleDependencies = [];
    return n;
  };

  it('same payload scores identically under every caller field list', () => {
    const scores = {};
    for (const [caller, fields] of Object.entries(FIELD_LISTS)) {
      const n = enrichLikeLive(normalizeJiraIssue(restrict(rawFull(), fields)));
      scores[caller] = scoreIssue(n, NOW);
    }
    assert.equal(scores.panelResolver.score, scores.actions.score);
    assert.equal(scores.issueContext.score, scores.actions.score);
    assert.equal(scores.actions.score, 100);
    assert.equal(scores.actions.verdict, 'GO');
  });

  it('MOBL-56 as described (owner, test plan, fresh) scores 100 GO', () => {
    const n = enrichLikeLive(normalizeJiraIssue(rawFull()));
    const r = scoreIssue(n, NOW);
    assert.equal(r.score, 100);
    assert.deepEqual(r.reasons, []);
  });

  it('the 57 scan score needs the Epic-only signal: no non-Epic route reaches 57', () => {
    // 100 - 57 = 43. Exhaustively, every combination of the other
    // signals summing to 43 includes NO_CONFLUENCE (-8, Epic only):
    // verified by brute force over the signal table (see research note
    // 7 Dec 2026). The simplest feasible route is pinned here: Epic
    // with no Confluence link, one open blocker, assignee 21+ open.
    const epic = rawFull();
    epic.fields.issuetype = { name: 'Epic' };
    epic.fields.issuelinks = [{ type: { name: 'blocks' }, inwardIssue: { key: 'MOBL-70', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } }];
    const n = enrichLikeLive(normalizeJiraIssue(epic));
    n.assigneeOpenCount = 25;
    n.linkedConfluence = false;
    n.staleDependencies = [];
    const r = scoreIssue(n, NOW);
    assert.equal(r.score, 57);
    assert.equal(r.verdict, 'CAUTION');
    assert.ok(r.reasons.some((x) => x.includes('No linked Confluence')));
  });

  it('MOBL-70 as seeded (unowned High, no test plan, To Do) scores 49 NO-GO', () => {
    // The release seed from the round-3 live verification: Task, no
    // owner, High priority, no test plan anywhere in the description,
    // updated yesterday. 100 - 25 (no owner) - 15 (no test plan) - 10
    // (high priority, no owner) = 50 raw, capped to 49 by the
    // unowned-high rule. The To Do cap (79) does not lower it further.
    const raw = rawFull();
    raw.key = 'MOBL-70';
    raw.fields.summary = 'Release seed NO-GO unowned';
    raw.fields.assignee = null;
    raw.fields.status = { name: 'To Do', statusCategory: { key: 'new' } };
    raw.fields.priority = { name: 'High' };
    raw.fields.description = 'Ship the unowned release';
    raw.fields.labels = [];
    raw.fields.fixVersions = [{ name: 'v2.4' }];
    const r = scoreIssue(normalizeJiraIssue(raw), NOW);
    assert.equal(r.rawScore, 50);
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons, [
      'No owner — nobody is accountable for shipping this (-25)',
      'No test plan — no evidence this was verified (-15)',
      'High priority with no owner — risk is unowned (-10)',
      'Capped at 49: unowned high-priority item (50 → 49)',
    ]);
  });

  it('MOBL-70 with a null description returns to raw 50 (null = no test plan, not unknown)', () => {
    // Dec 8: round 5 collapsed a null description into undefined, so it
    // read as "test plan unknown" and raw was 65 (100 - 25 - 10) while
    // the cap kept the score at 49. A null description is a successful
    // read of nothing — NO_TEST_PLAN fires, raw is back to 50.
    const raw = rawFull();
    raw.key = 'MOBL-70';
    raw.fields.summary = 'Release seed NO-GO unowned';
    raw.fields.assignee = null;
    raw.fields.status = { name: 'To Do', statusCategory: { key: 'new' } };
    raw.fields.priority = { name: 'High' };
    raw.fields.description = null;
    raw.fields.labels = [];
    raw.fields.fixVersions = [{ name: 'v2.4' }];
    const n = normalizeJiraIssue(raw);
    assert.equal(n.description, '');
    const r = scoreIssue(n, NOW);
    assert.equal(r.rawScore, 50);
    assert.equal(r.score, 49);
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons, [
      'No owner — nobody is accountable for shipping this (-25)',
      'No test plan — no evidence this was verified (-15)',
      'High priority with no owner — risk is unowned (-10)',
      'Capped at 49: unowned high-priority item (50 → 49)',
    ]);
  });
});

describe('description shape parity (GET vs search)', () => {
  // The same description text in three payload shapes: ADF with split
  // text nodes (a "Test plan:" broken across formatting runs, as a GET
  // returns it), ADF with one text node (as search rows usually carry
  // it), and a plain string. All three must normalize to the same text
  // and score the same — the split nodes used to join with a space
  // ("Test  plan"), which the test-plan regex does not match, so the
  // plan was silently lost and the issue scored -15 in one shape but
  // not the other.
  const base = () => ({
    key: 'S-1',
    fields: {
      summary: 'x',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      issuetype: { name: 'Story' },
      priority: { name: 'Medium' },
      assignee: { accountId: 'a', displayName: 'A', active: true },
      labels: [],
      created: daysAgo(2),
      updated: daysAgo(1),
      subtasks: [],
      issuelinks: [],
      resolution: null,
    },
  });
  const withDesc = (desc) => {
    const r = base();
    r.fields.description = desc;
    return r;
  };
  const splitAdf = { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test ' }, { type: 'text', text: 'plan: run the suite' }] }] };
  const singleAdf = { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test plan: run the suite' }] }] };

  it('split text nodes, one text node and a plain string normalize identically', () => {
    const n1 = normalizeJiraIssue(withDesc(splitAdf));
    const n2 = normalizeJiraIssue(withDesc(singleAdf));
    const n3 = normalizeJiraIssue(withDesc('Test plan: run the suite'));
    assert.equal(n1.description, 'Test plan: run the suite');
    assert.equal(n1.description, n2.description);
    assert.equal(n1.description, n3.description);
    assert.equal(TEST_PLAN_RE.test(n1.description), true);
  });

  it('the test-plan signal agrees across description shapes', () => {
    const score = (desc) => {
      const n = normalizeJiraIssue(withDesc(desc));
      n.assigneeOpenCount = 5; // workload fine, so only the test-plan signal can vary
      return scoreIssue(n, NOW);
    };
    const r1 = score(splitAdf);
    const r2 = score('Test plan: run the suite');
    assert.equal(r1.score, r2.score);
    assert.equal(r1.score, 100);
    assert.deepEqual(r1.reasons, []);
  });
});
