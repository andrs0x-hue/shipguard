# ShipGuard Privacy Policy

Last updated: 7 December 2026

ShipGuard is a Forge app for Jira, built by Andre Andrs as an entry for
CODEGEIST 2026. This policy explains what the app does with your data.

## What ShipGuard does

ShipGuard shows a "Ship Score" (0–100) with a GO / CAUTION / NO-GO verdict
for Jira work items, and answers release-readiness questions through a Rovo
agent (for example "which issues are riskiest to ship?" and "who is
overloaded?").

## Data the app accesses

When you use ShipGuard, the app reads the following data from your Jira site
through Atlassian's APIs, acting as you (`asUser`):

- Work item fields: assignee, priority, status, due date, fix versions,
  labels, linked issues, sub-tasks, comments, and update timestamps.
- Team membership, to answer workload questions.
- Confluence links attached to work items (whether a decision link exists).

The app reads this data only when you open the ShipGuard issue panel or ask
the ShipGuard Rovo agent a question. It does not run in the background and
does not scan your site on its own.

## Data the app does NOT collect, store, or share

- **No storage:** ShipGuard has no database and no external server. Scores
  are computed in memory when requested and are not saved anywhere.
- **No third parties:** The app sends no data to any service other than
  Atlassian's own APIs (Jira and the Teamwork Graph). It does not use
  analytics, advertising, or tracking of any kind.
- **No personal data retention:** The app does not store names, email
  addresses, or any other personal data. Any personal data shown (for
  example an assignee's name) comes live from your Jira site at the moment
  you ask, and is not kept.
- **No AI training:** Your data is not used to train any model.

## Atlassian data residency and security

ShipGuard runs on Atlassian's Forge platform. Data stays inside Atlassian's
infrastructure and is subject to Atlassian's own security and privacy
practices. The app requests only the scopes it needs to answer
release-readiness questions (read access to Jira work, users, JQL, and the
Teamwork Graph).

## Contact

Questions about this policy: andrs0x@gmail.com
