// ShipGuard issue-panel resolver: the UI Kit frontend calls getShipScore and
// gets the Ship Score for the work item open on screen.
//
// The issue key comes from the panel context when available, or from the
// payload when the frontend passes one explicitly. All reads run as the user
// (api.asUser()), so the panel only ever shows what that person can see.

import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { twgAll, Q, userAri } from '../twg.js';
import { scoreIssue, normalizeJiraIssue } from '../scoring.js';

const resolver = new Resolver();

resolver.define('getShipScore', async (req) => {
  const notes = [];
  const key = req.payload?.issueKey || req.context?.extension?.issue?.key || req.context?.issueKey;
  if (!key) return { error: 'No work item key in panel context. Open the panel from a Jira work item.' };

  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${key}?fields=summary,assignee,reporter,status,issuetype,priority,labels,description,created,updated,duedate,fixVersions,subtasks,issuelinks`);
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };

  const normalized = normalizeJiraIssue(await res.json());

  // Enrich the test-plan signal from the description text.
  normalized.testPlan = /test plan|how to test|testing notes/i.test(`${normalized.description || ''}`);

  // Enrich the overload signal from the Teamwork Graph (best effort — the
  // panel still renders if the graph cannot be read).
  if (normalized.assignee?.accountId) {
    try {
      const r = await twgAll('assignedWork', Q.assignedWork, { userId: userAri(normalized.assignee.accountId) }, 'atlassianUserAssignedJiraWorkItems', 1);
      if (r.ok) {
        const open = r.nodes.filter((n) => n.status?.name && !/^(done|closed|resolved)$/i.test(n.status.name));
        normalized.assigneeOpenCount = open.length;
      } else {
        notes.push(`assignee workload could not be read: ${r.error}`);
      }
    } catch (e) {
      notes.push('assignee workload could not be read');
    }
  }

  const result = scoreIssue(normalized);
  return { key, summary: normalized.summary, status: normalized.status, ...result, notes };
});

export const handler = resolver.getDefinitions();
