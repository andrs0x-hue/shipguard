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
import { scoreRaw } from "./enrich.js";
import { BUILD_ID } from "./build.js";

const log = (event, data) => console.log(JSON.stringify({ shipguard: event, ...data }));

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
    // Same scoreRaw() as the panel and the actions, with a real notes
    // array this time (round 4 passed [] and swallowed errors): when a
    // read failed, some signals are unknown and the badge says so with
    // a "?" instead of showing a clean-looking score built on missing
    // data. Unknown signals with NO failed read (e.g. no description to
    // check) are honest missing data, not a failure — no "?".
    const notes = [];
    const row = await scoreRaw(raw, { notes });
    const uncertain = row.applicable - row.evaluated > 0 && notes.length > 0;
    log("issue-context", { build: BUILD_ID, key, score: row.score, verdict: row.verdict, uncertain, notes: notes.length });
    return {
      status: {
        type: "lozenge",
        value: { label: `${row.score} ${row.verdict}${uncertain ? "?" : ""}`, type: LOZENGE_TYPE[row.verdict] || "default" },
      },
    };
  } catch (e) {
    return defaultStatus();
  }
}
