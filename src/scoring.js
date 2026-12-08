// ShipGuard scoring engine — pure JavaScript, zero Forge/Atlassian imports.
// Testable with plain `node --test`. The Jira panel resolver and the Rovo
// actions both call scoreIssue() on a NORMALIZED issue object (see
// normalizeJiraIssue() below), so the scoring rules live in exactly one place.
//
// Model: every issue starts at 100. Each risk signal deducts points.
// Verdict bands: >= 80 GO, 50-79 CAUTION, < 50 NO-GO. Score is clamped 0-100.
//
// Table-driven signals: every signal is one row in SIGNALS. Each row's
// evaluate() returns null (not applicable to this issue) or
// { state: 'fired' | 'clear' | 'unknown', points, label }. The tri-state is
// what makes confidence fall out for free: `evaluated` counts the signals
// that fired or cleared, `applicable` counts every signal that could be
// judged from the data (evaluated + unknown), and `totalSignals` is the
// whole table. So "N of M applicable signals evaluated" is exact — an issue
// with missing data scores from fewer signals and says so, instead of
// silently pretending the data was there, and a signal that simply does not
// apply (no blockers, not an Epic) never counts against confidence.
//
// Caps apply to the SCORE, not just the verdict: an open blocker caps the
// score at 79, an unowned high-priority item at 49, and a To Do item at 79.
// A cap only shows a reason line when it actually lowers the score.
// scoreIssue() returns rawScore (before caps) alongside score, so callers
// can sort by rawScore as a tie-break.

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

// "Done" is judged by status category first (Jira's own definition — every
// status belongs to exactly one category, keys new / indeterminate / done),
// OR the status name when it is a known Done name. The category is what
// catches custom Done statuses ("Shipped", "Released"); the name covers
// payloads where the category is absent or stale.
const DONE_STATUS_NAMES = new Set(['done', 'closed', 'resolved', 'complete', 'completed']);

export function isDoneStatus(statusName, statusCategoryKey) {
  const cat = String(statusCategoryKey || '').toLowerCase();
  if (cat) return cat === 'done'; // category is authoritative when present
  return DONE_STATUS_NAMES.has(String(statusName || '').toLowerCase());
}

// An owner only counts when the assignee is active. A deactivated account
// (someone who left) is nobody accountable — the item is unowned. Exported
// so the suggest-owner action can use the same definition as the scoring
// signals (round 5 did the same for hasTestPlan).
export function hasActiveOwner(issue) {
  const a = issue.assignee;
  return Boolean(a && (a.accountId || a.displayName) && a.active !== false);
}

export function isTodoStatus(statusName, statusCategoryKey) {
  if (String(statusCategoryKey || '').toLowerCase() === 'new') return true;
  return String(statusName || '').toLowerCase() === 'to do';
}

// Resolutions that close an item without shipping it. Normalized before
// matching: curly apostrophes (' / ') become straight ones and the match
// is case-insensitive, so "Won't Fix" counts however the payload spells
// it. Used by the release done count — these items are neither Done nor
// open.
const NOT_SHIPPED_RESOLUTIONS = new Set(["won't do", 'duplicate', "won't fix", 'cannot reproduce', 'declined', 'rejected']);

export function isClosedNotShipped(resolution) {
  const r = String(resolution || '').toLowerCase().replace(/[‘’]/g, "'");
  return NOT_SHIPPED_RESOLUTIONS.has(r);
}

const HIGH_PRIORITIES = new Set(['highest', 'critical', 'high', 'p1', 'blocker']);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function daysSince(isoDate, now) {
  if (!isoDate) return null;
  const d = (now - new Date(isoDate).getTime()) / MS_PER_DAY;
  return Number.isFinite(d) ? d : null;
}

export const TEST_PLAN_RE = /\b(test[\s-]?plan|how to test|testing notes|qa notes)\b/i;

export function hasTestPlan(issue) {
  if (issue.testPlan) return true;
  const text = `${issue.description || ''}\n${(issue.labels || []).join(' ')}`.toLowerCase();
  return TEST_PLAN_RE.test(text);
}

// A blocker entry is either a key string (legacy: assumed open) or
// { key, open } as produced by blockersOf().
function openBlockers(blockedBy) {
  return (Array.isArray(blockedBy) ? blockedBy : [])
    .map((b) => (typeof b === 'string' ? { key: b, open: true } : b))
    .filter((b) => b?.key && b?.open !== false);
}

// Signal table. `evaluate(issue, now)` returns null when the signal does not
// apply to this issue, otherwise { state, points, label } where state is
// 'fired' (deducts), 'clear' (judged, no risk), or 'unknown' (the data
// needed to judge it is missing — never a penalty, but it lowers
// confidence).
export const SIGNALS = [
  {
    code: 'NO_OWNER',
    evaluate: (issue) => {
      const hasOwner = hasActiveOwner(issue);
      return hasOwner
        ? { state: 'clear', points: 0, label: 'Has an owner' }
        : { state: 'fired', points: 25, label: 'No owner — nobody is accountable for shipping this' };
    },
  },
  {
    code: 'HIGH_PRIORITY_NO_OWNER',
    evaluate: (issue) => {
      const hasOwner = hasActiveOwner(issue);
      if (hasOwner) return null; // only meaningful for unowned items
      const prio = String(issue.priority || '').toLowerCase();
      if (!prio) return { state: 'unknown', points: 0, label: 'Priority unknown — cannot judge unowned risk' };
      return HIGH_PRIORITIES.has(prio)
        ? { state: 'fired', points: 10, label: 'High priority with no owner — risk is unowned' }
        : { state: 'clear', points: 0, label: 'Not high priority' };
    },
  },
  {
    code: 'NO_TEST_PLAN',
    evaluate: (issue) => {
      if (['epic', 'sub-task', 'subtask'].includes(String(issue.issueType || '').toLowerCase())) return null;
      if (issue.testPlan === true) return { state: 'clear', points: 0, label: 'Has a test plan' };
      if (issue.testPlan === false) return { state: 'fired', points: 15, label: 'No test plan — no evidence this was verified' };
      // testPlan unknown: the description text can still prove one exists.
      if (issue.description === undefined) return { state: 'unknown', points: 0, label: 'Test plan unknown — no description to check' };
      return hasTestPlan(issue)
        ? { state: 'clear', points: 0, label: 'Has a test plan' }
        : { state: 'fired', points: 15, label: 'No test plan — no evidence this was verified' };
    },
  },
  {
    code: 'BLOCKED',
    evaluate: (issue) => {
      if (!Array.isArray(issue.blockedBy)) return { state: 'unknown', points: 0, label: 'Blockers unknown — link data missing' };
      if (issue.blockedBy.length === 0) return { state: 'clear', points: 0, label: 'No blockers' };
      const open = openBlockers(issue.blockedBy);
      if (open.length === 0) return { state: 'clear', points: 0, label: 'Blockers are all done' };
      const points = Math.min(open.length * 20, 30);
      return {
        state: 'fired',
        points,
        label: `Blocked by ${open.length} open work item${open.length > 1 ? 's' : ''} (${open.map((b) => b.key).join(', ')})`,
      };
    },
  },
  {
    code: 'STALE_DEPENDENCY',
    evaluate: (issue) => {
      // Only meaningful when blockers exist: [] means "blockers exist and
      // all moved recently", undefined means the freshness read never ran
      // or failed. Set by the enricher (one batched JQL over the blocker keys).
      const hasBlockers = openBlockers(issue.blockedBy).length > 0;
      if (!hasBlockers) return null;
      if (!Array.isArray(issue.staleDependencies)) return { state: 'unknown', points: 0, label: 'Blocker freshness unknown' };
      if (issue.staleDependencies.length === 0) return { state: 'clear', points: 0, label: 'Dependencies are moving' };
      return {
        state: 'fired',
        points: 10,
        label: `Stale dependenc${issue.staleDependencies.length > 1 ? 'ies' : 'y'}: ${issue.staleDependencies.join(', ')} (no movement in 14+ days)`,
      };
    },
  },
  {
    code: 'NO_CONFLUENCE_LINK',
    evaluate: (issue) => {
      // Epics only, and only when the enricher actually checked the remote
      // links: undefined means "not checked", never a penalty.
      if (String(issue.issueType || '').toLowerCase() !== 'epic') return null;
      if (issue.linkedConfluence === true) return { state: 'clear', points: 0, label: 'Has a linked Confluence decision' };
      if (issue.linkedConfluence === false) return { state: 'fired', points: 8, label: 'No linked Confluence decision / design doc' };
      return { state: 'unknown', points: 0, label: 'Confluence links unknown — remote links not read' };
    },
  },
  {
    code: 'ASSIGNEE_OVERLOAD',
    evaluate: (issue) => {
      const hasOwner = hasActiveOwner(issue);
      if (!hasOwner) return null; // only meaningful for owned items
      if (typeof issue.assigneeOpenCount !== 'number') return { state: 'unknown', points: 0, label: 'Assignee workload unknown' };
      if (issue.assigneeOpenCount > 20) return { state: 'fired', points: 15, label: 'Assignee has 21+ open items — severely overloaded' };
      if (issue.assigneeOpenCount > 10) return { state: 'fired', points: 10, label: 'Assignee has 11-20 open items — overloaded' };
      return { state: 'clear', points: 0, label: 'Assignee workload is fine' };
    },
  },
  {
    code: 'STALE_ISSUE',
    evaluate: (issue, now) => {
      const ageDays = daysSince(issue.updated, now);
      if (ageDays === null) return { state: 'unknown', points: 0, label: 'Last update unknown' };
      if (ageDays >= 30) return { state: 'fired', points: 15, label: 'No update in 30+ days while still open' };
      if (ageDays >= 14) return { state: 'fired', points: 10, label: 'No update in 14+ days while still open' };
      return { state: 'clear', points: 0, label: 'Updated recently' };
    },
  },
  {
    code: 'SUBTASKS',
    evaluate: (issue) => {
      const st = issue.subtasks;
      if (!st) return { state: 'unknown', points: 0, label: 'Sub-tasks unknown' };
      if (!(st.total > 0)) return { state: 'clear', points: 0, label: 'No sub-tasks' };
      if (st.done >= st.total) return { state: 'clear', points: 0, label: 'All sub-tasks done' };
      if (st.done === 0 && st.total > 2) return { state: 'fired', points: 10, label: 'Sub-tasks exist but none are done yet' };
      return { state: 'fired', points: 5, label: 'Sub-tasks still open' };
    },
  },
];

// Score caps. Each cap names the worst score an issue with that property can
// get, however clean the rest of it looks: a blocked item is never GO, an
// unowned high-priority item is never CAUTION-or-better, and work that has
// not started is never GO. `applies(issue)` decides, `limit` is the cap.
const CAPS = [
  {
    code: 'CAP_OPEN_BLOCKER',
    limit: 79,
    applies: (issue) => openBlockers(issue.blockedBy).length > 0,
    desc: 'blocked by an open work item',
  },
  {
    code: 'CAP_UNOWNED_HIGH',
    limit: 49,
    applies: (issue) => {
      const hasOwner = hasActiveOwner(issue);
      return !hasOwner && HIGH_PRIORITIES.has(String(issue.priority || '').toLowerCase());
    },
    desc: 'unowned high-priority item',
  },
  {
    code: 'CAP_TODO',
    limit: 79,
    applies: (issue) => isTodoStatus(issue.status, issue.statusCategory),
    desc: 'work has not started (To Do)',
  },
];

/**
 * Score one normalized issue.
 * @param {object} issue Normalized issue — every field optional. Missing data
 *   is "unknown" (the signal is not evaluated), EXCEPT the absence signals,
 *   which only fire when the caller explicitly passes the field as
 *   null/false/[]. Fields:
 *   { key, status, statusCategory, issueType, priority, assignee,
 *     assigneeOpenCount, testPlan, description, labels,
 *     blockedBy[{key,open}], staleDependencies, linkedConfluence, created,
 *     updated, fixVersions[], dueDate, subtasks{total,done} }
 * @param {Date} [now] Clock override (tests).
 * @returns {{ score:number, rawScore:number, verdict:string, reasons:string[],
 *   details:object[], evaluated:number, applicable:number, totalSignals:number,
 *   confidence:string }}
 */
export function scoreIssue(issue = {}, now = new Date()) {
  // Done items ship by definition — nothing to gate.
  if (isDoneStatus(issue.status, issue.statusCategory)) {
    return {
      score: 100,
      rawScore: 100,
      verdict: VERDICTS.GO,
      reasons: ['Already Done — nothing blocking shipment'],
      details: [],
      evaluated: 0,
      applicable: 0,
      totalSignals: SIGNALS.length,
      confidence: 'Done — no signals needed',
    };
  }

  const details = [];
  let rawScore = 100;

  for (const signal of SIGNALS) {
    const result = signal.evaluate(issue, now);
    if (!result) continue; // not applicable — never counted
    if (result.state === 'fired') {
      rawScore -= result.points;
      details.push({ code: signal.code, label: result.label, points: result.points, state: 'fired' });
    } else if (result.state === 'clear') {
      details.push({ code: signal.code, label: result.label, points: 0, state: 'clear' });
    } else {
      details.push({ code: signal.code, label: result.label, points: 0, state: 'unknown' });
    }
  }

  rawScore = Math.max(0, Math.min(100, rawScore));

  // Caps apply to the score. A cap only earns a reason line when it actually
  // lowers the score.
  let score = rawScore;
  const capDetails = [];
  for (const cap of CAPS) {
    if (cap.applies(issue) && score > cap.limit) {
      capDetails.push({ code: cap.code, label: `Capped at ${cap.limit}: ${cap.desc} (${score} → ${cap.limit})`, points: score - cap.limit, state: 'capped' });
      score = cap.limit;
    }
  }
  score = Math.max(0, Math.min(100, score));

  // Reasons: fired signals + applied caps, most expensive first. A cap's
  // label already carries its "(before → limit)" transition, so it gets no
  // redundant "(-N)" suffix.
  const reasonEntries = [...details.filter((d) => d.state === 'fired'), ...capDetails].sort((a, b) => b.points - a.points);
  const reasons = reasonEntries.map((d) => (d.state === 'capped' ? d.label : `${d.label} (-${d.points})`));

  const evaluated = details.filter((d) => d.state === 'fired' || d.state === 'clear').length;
  const applicable = details.length; // evaluated + unknown; not-applicable signals never enter details
  const totalSignals = SIGNALS.length;
  return {
    score,
    rawScore,
    verdict: bandFor(score),
    reasons,
    details: [...details, ...capDetails],
    evaluated,
    applicable,
    totalSignals,
    confidence: `${evaluated} of ${applicable} applicable signals evaluated`,
  };
}

/**
 * One "is blocked by" link list -> [{ key, open }]. `open` is false only
 * when the blocking issue's status category is Done (or its status name is a
 * known Done name when no category is present); a blocker whose status we
 * cannot see is conservatively treated as open.
 */
export function blockersOf(links) {
  return (Array.isArray(links) ? links : [])
    .filter((l) => l?.type?.name?.toLowerCase() === 'blocks' && l.inwardIssue?.key)
    .map((l) => {
      const st = l.inwardIssue?.fields?.status || {};
      return { key: l.inwardIssue.key, open: !isDoneStatus(st.name, st.statusCategory?.key) };
    });
}

// Browse URL for a work item, derived from the REST `self` link of any issue
// payload (https://<site>/rest/api/3/issue/<id> -> https://<site>/browse/<key>).
export function browseUrl(issueJson) {
  const self = issueJson?.self || '';
  const m = self.match(/^(https?:\/\/[^/]+)\/rest\/api\/\d+\/issue\//);
  if (m && issueJson?.key) return `${m[1]}/browse/${issueJson.key}`;
  return null;
}

/**
 * Map a raw Jira REST issue (GET /rest/api/3/issue/{key}, or one row of
 * GET /rest/api/3/search/jql) to the normalized shape scoreIssue() expects.
 * Pure function — no network calls.
 * `staleDependencies` / `assigneeOpenCount` / `linkedConfluence` are
 * enriched by the caller (see enrich.js) and left undefined here when the
 * raw payload cannot prove them.
 */
function adfText(node) {
  if (!node) return '';
  if (typeof node.text === 'string') return node.text;

  const kids = Array.isArray(node.content) ? node.content.map(adfText).filter(Boolean) : [];

  // Inline containers (paragraph, heading) hold contiguous text: sibling
  // text nodes are one run split by formatting ("Test " + "plan: ..."),
  // so they join with nothing. Joining them with a space corrupts split
  // words — "Test  plan" (double space) no longer matches the test-plan
  // regex, so a formatted "Test plan:" reads as no test plan at all.
  // Block containers (doc, lists, list items, table cells) join with a
  // newline, which the regex still treats as a single whitespace.
  return kids.join(['paragraph', 'heading'].includes(node.type) ? '' : '\n');
}

export function normalizeJiraIssue(jiraIssue) {
  const f = jiraIssue?.fields || {};
  const links = Array.isArray(f.issuelinks) ? f.issuelinks : [];

  const subtasks = Array.isArray(f.subtasks)
    ? {
      total: f.subtasks.length,
      done: f.subtasks.filter((s) => isDoneStatus(s?.fields?.status?.name, s?.fields?.status?.statusCategory?.key)).length,
    }
    : { total: 0, done: 0 };

  return {
    key: jiraIssue?.key || null,
    summary: f.summary || null,
    webUrl: browseUrl(jiraIssue),
    status: f.status?.name || null,
    statusCategory: f.status?.statusCategory?.key || null,
    // Resolution matters for release reporting: an item closed as Won't Do
    // or Duplicate is Done by category but did not ship.
    resolution: f.resolution?.name || null,
    issueType: f.issuetype?.name || null,
    priority: f.priority?.name || null,
    // active is kept so a deactivated assignee counts as unowned. The REST
    // payload may omit it; undefined means "not known", never "inactive".
    assignee: f.assignee ? { accountId: f.assignee.accountId, displayName: f.assignee.displayName, active: f.assignee.active } : null,
    reporter: f.reporter ? { accountId: f.reporter.accountId, displayName: f.reporter.displayName } : null,
    // Undefined = "unknown, don't penalize": the enricher fills these in.
    testPlan: undefined,
    // Description: an empty description is a successful read of nothing
    // — the strongest evidence there is no test plan — so null (or an
    // empty ADF doc) normalizes to "" and NO_TEST_PLAN fires. "Unknown"
    // means "couldn't read it": only a key absent from the payload stays
    // undefined. (Round 5 collapsed null into undefined, which made
    // MOBL-70 read as raw 65 instead of its true raw 50 — the cap kept
    // the verdict, but the raw score was wrong.)
    description: "description" in f
      ? (f.description?.content
        ? adfText(f.description)
        : typeof f.description === 'string'
          ? f.description
          : "")
      : undefined,
    labels: Array.isArray(f.labels) ? f.labels : [],
    blockedBy: blockersOf(links),
    staleDependencies: undefined,
    linkedConfluence: undefined,
    created: f.created || null,
    updated: f.updated || null,
    inRelease: Array.isArray(f.fixVersions) && f.fixVersions.length > 0 ? true : undefined,
    fixVersions: Array.isArray(f.fixVersions) ? f.fixVersions.map((v) => v.name) : [],
    dueDate: f.duedate || null,
    subtasks,
    assigneeOpenCount: undefined,
  };
}
