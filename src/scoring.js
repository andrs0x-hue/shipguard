// ShipGuard scoring engine — pure JavaScript, zero Forge/Atlassian imports.
// Testable with plain `node --test`. The Jira panel resolver and the Rovo
// actions both call scoreIssue() on a NORMALIZED issue object (see
// normalizeJiraIssue() below), so the scoring rules live in exactly one place.
//
// Model: every issue starts at 100. Each risk signal deducts points.
// Verdict bands: >= 80 GO, 50-79 CAUTION, < 50 NO-GO. Score is clamped 0-100.

export const VERDICTS = {
  GO: 'GO',
  CAUTION: 'CAUTION',
  NO_GO: 'NO-GO',
};

export function bandFor(score) {
  if (score >= 80) return VERDICTS.GO;
  if (score >= 50) return VERDICTS.CAUTION;
  return VERDICTS.NO_GO;
}

// Deduction table. `points` is the max deduction for that signal; some
// signals scale (e.g. one open blocker -20, capped at -30 for many).
export const SIGNALS = {
  NO_OWNER: { points: 25, label: 'No owner — nobody is accountable for shipping this' },
  HIGH_PRIORITY_NO_OWNER: { points: 10, label: 'High priority with no owner — risk is unowned' },
  NO_TEST_PLAN: { points: 15, label: 'No test plan — no evidence this was verified' },
  NO_REVIEWER: { points: 10, label: 'No reviewer / approver set' },
  BLOCKED: { points: 20, label: 'Blocked by an open work item', cap: 30 },
  STALE_DEPENDENCY: { points: 10, label: 'A dependency has not moved in 14+ days' },
  NO_CONFLUENCE_LINK: { points: 8, label: 'No linked Confluence decision / design doc' },
  ASSIGNEE_OVERLOAD: { points: 10, label: 'Assignee has 11-20 open items — overloaded' },
  ASSIGNEE_SEVERE_OVERLOAD: { points: 15, label: 'Assignee has 21+ open items — severely overloaded' },
  STALE_ISSUE: { points: 10, label: 'No update in 14+ days while still open' },
  VERY_STALE_ISSUE: { points: 15, label: 'No update in 30+ days while still open' },
  NO_RELEASE_TARGET: { points: 5, label: 'No fix version / due date on a release-tracked item' },
  SUBTASKS_OPEN: { points: 5, label: 'Sub-tasks still open' },
  SUBTASKS_UNTOUCHED: { points: 10, label: 'Sub-tasks exist but none are done yet' },
  NO_RECENT_ACTIVITY: { points: 5, label: 'No comments or activity in 14+ days' },
};

const DONE_STATUSES = new Set(['done', 'closed', 'resolved', 'complete', 'completed']);
const HIGH_PRIORITIES = new Set(['highest', 'critical', 'high', 'p1', 'blocker']);
const RELEASE_TRACKED_TYPES = new Set(['epic', 'story', 'task']);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function daysSince(isoDate, now) {
  if (!isoDate) return null;
  const d = (now - new Date(isoDate).getTime()) / MS_PER_DAY;
  return Number.isFinite(d) ? d : null;
}

function hasTestPlan(issue) {
  if (issue.testPlan) return true;
  const text = `${issue.description || ''}\n${(issue.labels || []).join(' ')}`.toLowerCase();
  if (/(test plan|test-plan|testplan|how to test|testing notes|qa notes)/.test(text)) return true;
  return false;
}

/**
 * Score one normalized issue.
 * @param {object} issue Normalized issue — every field optional, missing data
 *   is treated as "signal not observed" EXCEPT the absence signals below
 *   (no owner, no test plan, no reviewer, no Confluence link), which only
 *   fire when the caller explicitly passes the field as null/false/[].
 *   Fields:
 *   { key, status, statusCategory, issueType, priority, assignee,
 *     assigneeOpenCount, testPlan, description, labels, reviewers,
 *     blockedBy[], staleDependencies, linkedConfluence, created, updated,
 *     lastCommentAt, inRelease, fixVersions[], dueDate, subtasks{total,done} }
 * @param {Date} [now] Clock override (tests).
 * @returns {{ score:number, verdict:string, reasons:string[], details:object[] }}
 */
export function scoreIssue(issue = {}, now = new Date()) {
  const reasons = [];
  const details = [];
  let score = 100;

  const deduct = (signal, extra) => {
    const def = SIGNALS[signal];
    const points = extra?.points ?? def.points;
    score -= points;
    const label = extra?.label || def.label;
    reasons.push(`${label} (-${points})`);
    details.push({ code: signal, label, points });
  };

  const statusName = String(issue.status || issue.statusCategory || '').toLowerCase();
  const isDone = DONE_STATUSES.has(statusName) || String(issue.statusCategory || '').toLowerCase() === 'done';

  // Done items ship by definition — nothing to gate.
  if (isDone) {
    return { score: 100, verdict: VERDICTS.GO, reasons: ['Already Done — nothing blocking shipment'], details: [] };
  }

  // 1. Ownership
  const hasOwner = Boolean(issue.assignee && (issue.assignee.accountId || issue.assignee.displayName));
  if (!hasOwner) {
    deduct('NO_OWNER');
    const prio = String(issue.priority || '').toLowerCase();
    if (HIGH_PRIORITIES.has(prio)) deduct('HIGH_PRIORITY_NO_OWNER');
  }

  // 2. Test plan
  if (issue.testPlan === null || issue.testPlan === false || (issue.testPlan === undefined && issue.description !== undefined && !hasTestPlan(issue))) {
    deduct('NO_TEST_PLAN');
  }

  // 3. Reviewer / approver
  if (Array.isArray(issue.reviewers) && issue.reviewers.length === 0) {
    deduct('NO_REVIEWER');
  }

  // 4. Blockers — each open blocker -20, capped at -30 total.
  const blockers = Array.isArray(issue.blockedBy) ? issue.blockedBy : [];
  if (blockers.length > 0) {
    const openBlockers = blockers.filter((b) => typeof b === 'string' || b?.open !== false);
    if (openBlockers.length > 0) {
      const points = Math.min(openBlockers.length * SIGNALS.BLOCKED.points, SIGNALS.BLOCKED.cap);
      deduct('BLOCKED', {
        points,
        label: `Blocked by ${openBlockers.length} open work item${openBlockers.length > 1 ? 's' : ''} (${openBlockers.map((b) => (typeof b === 'string' ? b : b.key)).join(', ')})`,
      });
    }
  }

  // 5. Stale dependencies
  if (Array.isArray(issue.staleDependencies) && issue.staleDependencies.length > 0) {
    deduct('STALE_DEPENDENCY', {
      label: `Stale dependenc${issue.staleDependencies.length > 1 ? 'ies' : 'y'}: ${issue.staleDependencies.join(', ')} (no movement in 14+ days)`,
    });
  }

  // 6. Confluence decision link (Epic / Story / Task only)
  const type = String(issue.issueType || '').toLowerCase();
  if (RELEASE_TRACKED_TYPES.has(type) && issue.linkedConfluence === false) {
    deduct('NO_CONFLUENCE_LINK');
  }

  // 7. Assignee overload (open items assigned to the same person)
  if (hasOwner && typeof issue.assigneeOpenCount === 'number') {
    if (issue.assigneeOpenCount > 20) deduct('ASSIGNEE_SEVERE_OVERLOAD');
    else if (issue.assigneeOpenCount > 10) deduct('ASSIGNEE_OVERLOAD');
  }

  // 8. Staleness — no update while still open
  const ageDays = daysSince(issue.updated, now);
  if (ageDays !== null) {
    if (ageDays > 30) deduct('VERY_STALE_ISSUE');
    else if (ageDays > 14) deduct('STALE_ISSUE');
  }

  // 9. Release target (only when the issue is tracked for a release)
  if (issue.inRelease === true) {
    const hasTarget = (Array.isArray(issue.fixVersions) && issue.fixVersions.length > 0) || Boolean(issue.dueDate);
    if (!hasTarget) deduct('NO_RELEASE_TARGET');
  }

  // 10. Sub-tasks
  if (issue.subtasks && issue.subtasks.total > 0) {
    if (issue.subtasks.done === 0 && issue.subtasks.total > 2) deduct('SUBTASKS_UNTOUCHED');
    else if (issue.subtasks.done < issue.subtasks.total) deduct('SUBTASKS_OPEN');
  }

  // 11. Quiet thread — no comments/activity in 14+ days
  const lastActivity = daysSince(issue.lastCommentAt || issue.updated, now);
  if (lastActivity !== null && lastActivity > 14 && issue.lastCommentAt) {
    deduct('NO_RECENT_ACTIVITY');
  }

  score = Math.max(0, Math.min(100, score));
  return { score, verdict: bandFor(score), reasons, details };
}

/**
 * Map a raw Jira REST issue (GET /rest/api/3/issue/{key}) to the normalized
 * shape scoreIssue() expects. Pure function — no network calls.
 * `blockedBy` / `staleDependencies` / `assigneeOpenCount` / `linkedConfluence`
 * are enriched by the caller (resolver / actions) and left undefined here
 * when the raw payload cannot prove them.
 */
export function normalizeJiraIssue(jiraIssue) {
  const f = jiraIssue?.fields || {};
  const links = Array.isArray(f.issuelinks) ? f.issuelinks : [];

  // Jira link type "blocks" / "is blocked by": outward = this issue blocks the
  // other; inward "is blocked by" = the other blocks this issue.
  const blockedBy = links
    .filter((l) => l?.type?.name?.toLowerCase() === 'blocks' && l.inwardIssue)
    .map((l) => l.inwardIssue.key)
    .filter(Boolean);

  const linkedConfluence = links.some((l) => {
    const outward = l?.outwardIssue;
    return outward && /confluence/i.test(outward?.fields?.issuetype?.name || '');
  });

  const subtasks = Array.isArray(f.subtasks)
    ? { total: f.subtasks.length, done: f.subtasks.filter((s) => DONE_STATUSES.has(String(s?.fields?.status?.name || '').toLowerCase())).length }
    : { total: 0, done: 0 };

  return {
    key: jiraIssue?.key || null,
    summary: f.summary || null,
    status: f.status?.name || null,
    statusCategory: f.status?.statusCategory?.key || null,
    issueType: f.issuetype?.name || null,
    priority: f.priority?.name || null,
    assignee: f.assignee ? { accountId: f.assignee.accountId, displayName: f.assignee.displayName } : null,
    reporter: f.reporter ? { accountId: f.reporter.accountId, displayName: f.reporter.displayName } : null,
    // Undefined = "unknown, don't penalize": the resolver fills these in.
    testPlan: undefined,
    description: f.description?.content
      ? f.description.content.flatMap((b) => (b.content || []).map((c) => c.text || '')).join('\n')
      : typeof f.description === 'string'
        ? f.description
        : undefined,
    labels: Array.isArray(f.labels) ? f.labels : [],
    reviewers: undefined,
    blockedBy,
    staleDependencies: undefined,
    linkedConfluence: linkedConfluence || undefined,
    created: f.created || null,
    updated: f.updated || null,
    lastCommentAt: undefined,
    inRelease: Array.isArray(f.fixVersions) && f.fixVersions.length > 0 ? true : undefined,
    fixVersions: Array.isArray(f.fixVersions) ? f.fixVersions.map((v) => v.name) : [],
    dueDate: f.duedate || null,
    subtasks,
    assigneeOpenCount: undefined,
  };
}
