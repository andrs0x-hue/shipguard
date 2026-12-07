// ShipGuard issue-context status — the dynamic-properties handler for the
// jira:issueContext module.
//
// The old jira:issueGlance module is deprecated; jira:issueContext is its
// replacement. It adds a collapsible panel on the right side of the issue
// view, with a `label` ("ShipGuard") and a `status` lozenge next to it.
// The static status in the manifest is the default ("ShipGuard"); this
// handler replaces it per issue with the live Ship Score lozenge, e.g.
// "79 CAUTION", so a judge sees the verdict without opening "View app
// actions". Expanding the panel renders the same UI Kit frontend as the
// issue panel (same getShipScore resolver), so the badge and the detail
// view can never disagree.
//
// The handler receives the dynamic-properties payload
// { cloudId, extension: { type: "jira:issueContext", issue: { key, ... },
// project: { key, ... } } }. It never throws: on any failure it returns
// the neutral default lozenge, so the panel still renders.
//
// Docs: https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-issue-context/
// Known platform risk (FRGE-1948): on some instances Jira never calls the
// dynamicProperties handler, so the badge stays at the static default.
// That degrades to today's discoverability (panel behind "View app
// actions"), it never shows a wrong score.

import api, { route } from "@forge/api";
import { normalizeJiraIssue } from "./scoring.js";
import { enrichAndScore, enrichStaleDeps } from "./enrich.js";
import { resolveWebUrl } from "./site.js";

const FIELDS = "summary,assignee,reporter,status,issuetype,priority,labels,description,created,updated,duedate,fixVersions,subtasks,issuelinks,resolution";

// Lozenge appearance per verdict (Forge status value types).
const LOZENGE_TYPE = { GO: "success", CAUTION: "moved", "NO-GO": "removed" };

const defaultStatus = () => ({ status: { type: "lozenge", value: { label: "ShipGuard", type: "default" } } });

export async function issueContextStatus(event) {
  const payload = event?.payload || event;
  const key = String(payload?.extension?.issue?.key || payload?.context?.jira?.issueKey || "").trim().toUpperCase();
  if (!key) return defaultStatus();
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=${FIELDS}`);
    if (!res.ok) return defaultStatus();
    const raw = await res.json();
    const normalized = normalizeJiraIssue(raw);
    await resolveWebUrl(normalized, raw.self);
    await enrichStaleDeps([normalized], []);
    const result = await enrichAndScore(normalized, { notes: [] });
    return {
      status: {
        type: "lozenge",
        value: { label: `${result.score} ${result.verdict}`, type: LOZENGE_TYPE[result.verdict] || "default" },
      },
    };
  } catch (e) {
    return defaultStatus();
  }
}
