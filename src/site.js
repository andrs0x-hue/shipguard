// ShipGuard site URL — the one place that turns an issue key into the
// https://<site>/browse/<key> link Rovo renders as a clickable link.
//
// Round-4 root cause: normalizeJiraIssue() derived webUrl from the REST
// `self` link, but /search/jql rows carry no usable `self` (either absent,
// or on the api.atlassian.com gateway host, where the regex needs /rest
// right after the host) — so withUrl was 0, mdLink fell back to a bare
// key, and Rovo rendered the bare key as an "Unsupported content" pill.
// The fix is to stop deriving the URL from the payload: read the site URL
// once from GET /rest/api/3/serverInfo (baseUrl) and build
// ${baseUrl}/browse/${key} from the key, which the response always has.
//
// Scope check (round 4): serverInfo needs NO extra scope — the Jira REST
// docs list it as "Permissions required: None. OAuth 2.0 scopes required:
// Any Scope", so the existing read:jira-work covers it. If the call fails
// anyway, resolveWebUrl() keeps whatever `self` parsing produced and the
// caller must say so loudly (a note), never silently ship a bare key.

import api, { route } from "@forge/api";

// Memoized per container: the site base URL never changes for an install,
// and serverInfo is one extra round-trip we only want to pay once. The
// promise (not the value) is cached, so concurrent first callers share one
// in-flight read.
let cachedBaseUrlPromise = null;
let siteProbeLogged = false;

async function fetchBaseUrl() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (!res.ok) return null;
    const json = await res.json();
    // baseUrl is the site URL; displayUrl is the fallback (same value on
    // Cloud, but older payloads only carry one of them).
    return json?.baseUrl || json?.displayUrl || null;
  } catch (e) {
    return null;
  }
}

export function siteBaseUrl() {
  if (!cachedBaseUrlPromise) cachedBaseUrlPromise = fetchBaseUrl();
  return cachedBaseUrlPromise;
}

// Test-only reset for the memoized value (unit tests run several serverInfo
// answers in one process).
export function resetSiteBaseUrl() {
  cachedBaseUrlPromise = null;
  siteProbeLogged = false;
}

// Log the `self` shape of one raw issue payload next to the resolved
// baseUrl, once per container — this is what tells a later debugging round
// whether `self` was missing or on the api.atlassian.com gateway host.
export function logSiteProbe(self, baseUrl) {
  if (siteProbeLogged) return;
  siteProbeLogged = true;
  console.log(JSON.stringify({ shipguard: "site-base-url", self: self || null, baseUrl: baseUrl || null }));
}

// Set normalized.webUrl from the site base URL when we have one; otherwise
// keep whatever normalizeJiraIssue() derived from `self` (the fallback for
// hosts where serverInfo fails). Returns the webUrl, or null when neither
// source produced one — callers must flag that loudly, never ship it
// silently as a bare key.
export async function resolveWebUrl(normalized, rawSelf) {
  const baseUrl = await siteBaseUrl();
  if (baseUrl && normalized?.key) normalized.webUrl = `${baseUrl}/browse/${normalized.key}`;
  logSiteProbe(rawSelf, baseUrl);
  return normalized?.webUrl || null;
}
// Self-parsing fallback lives in normalizeJiraIssue() (browseUrl): it is
// kept as the fallback when serverInfo fails, and its regex already
// returns null for api.atlassian.com gateway hosts, so no second fallback
// is needed here.
