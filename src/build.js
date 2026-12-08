// ShipGuard build identifier — bump on EVERY deploy.
//
// The MOBL-56 round-5 mystery (release scan said 57 CAUTION, panel and
// per-issue agent said 100 GO) could not be classified from the logs,
// because nothing in the responses said which build answered. Every
// action response carries `build`, and issueContextStatus logs it, so a
// live rerun can prove whether the answering build is the one just
// deployed (environment / stale-build hypothesis) or not.
//
// Scheme: YYYYMMDD-r<N>, where <N> counts the round-5+ deploys that day
// (r5, r5.1, r5.2, ...). Bump the trailing segment on every deploy and
// record the new value in GOAL.md. It is a deployment label, not a secret.
// The date part rolls over with the deploy date: r5.2 was 2026-12-07,
// r5.3 is the first deploy of 2026-12-08.
export const BUILD_ID = "20261208-r5.10";
