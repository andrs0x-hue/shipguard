// ShipGuard issue-panel resolver: the UI Kit frontend calls getShipScore and
// gets the Ship Score for the work item open on screen.
//
// The issue key comes from the panel context when available, or from the
// payload when the frontend passes one explicitly. All reads run as the user
// (api.asUser()), so the panel only ever shows what that person can see.
// Enrichment + scoring live in src/enrich.js / src/scoring.js — the same
// path the Rovo actions use, so the panel and the agent can never disagree.

import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { normalizeJiraIssue } from '../scoring.js';
import { enrichAndScore, enrichStaleDeps } from '../enrich.js';
import { resolveWebUrl } from '../site.js';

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

  const raw = await res.json();
  const normalized = normalizeJiraIssue(raw);
  await resolveWebUrl(normalized, raw.self);
  await enrichStaleDeps([normalized], notes);
  const result = await enrichAndScore(normalized, { notes });
  return { key, summary: normalized.summary, status: normalized.status, webUrl: normalized.webUrl, ...result, notes };
});

export const handler = resolver.getDefinitions();
