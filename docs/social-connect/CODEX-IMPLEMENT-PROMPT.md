GOAL: Make every registered user able to connect their own LinkedIn and Facebook Page and publish to it, by implementing phases P1-P4 of SOCIAL-CONNECT-AUDIT.md in backend and frontend, with tests, docs and IMPLEMENTATION-REPORT.md. Do not stop until the DONE WHEN conditions below are met or are blocked and logged.

Work fully autonomously. Do not ask me questions and do not wait for me: decide, log the decision, continue until done.

CONTEXT
Project root: D:\personal\projects\content-automation-systems  (two separate git repos: backend\ and frontend\).
Goal: any registered user can connect THEIR OWN LinkedIn and Facebook Page and publish to it (today only the author can). The complete audit + implementation spec is:
  D:\personal\projects\content-automation-systems\SOCIAL-CONNECT-AUDIT.md
Read it fully first. It is the source of truth (verified map of the current code, findings, decisions D1-D11, schema, API contract, per-file tasks, tests, phases). Also obey section 0 of that file and the repo rules in backend\CLAUDE.md and frontend\CLAUDE.md (layering route->controller->service, config only via src/app/config, no tokens in logs/responses, docs/data-model.md + docs/decisions.md updates, Biome, Vitest E2E, Next.js 16 docs in frontend\node_modules\next\dist\docs\ before using a Next API).

WHAT TO IMPLEMENT (code only; the external console/Meta-review work in section 9 is the owner's, skip it)
Do phases P1, P2, P3 (code parts only: legal pages, deauthorize/data-deletion endpoints, cron + reconnect email, audit actions) and P4 (multi-account, D11 block, select-many Pages, default connection, publish `targets`, LinkedIn Posts API behind the LINKEDIN_USE_POSTS_API flag) from section 10, in that order, each as small logical steps. Use the defaults given for [DECISION] items (D3 yes, D4 classic Facebook Login, D11 block). Keep legacy request shapes working (`platformKeys`, `DELETE /connections/:platform`, existing ?connected/?select/?error params) so existing tests still pass.

HARD SAFETY RULES
1. The backend .env DATABASE_URL points at a CLOUD database that the deployed app may use. NEVER run migrations, tests, seeds or any script against it. Use the local dev Postgres (port 5433) and local Redis (6379) described in backend\docs\decisions.md ("Local dev environment") and the npm scripts devdb:start / devredis:start. Override DATABASE_URL (and Redis settings if needed) in the shell for every prisma/test command so the cloud URL is never used; verify the host in the URL before each migrate/test. If you cannot get a local DB running, write the migration SQL/Prisma schema and tests anyway, run typecheck + lint + the tests that do not need a DB, and log the blocker.
2. Never print, log, commit or copy secret values from any .env file. Do not edit .env files; only .env.example (names only).
3. No real calls to Facebook/LinkedIn. Fake the provider at the connector/publisher seam (registerPublisher, connector registry) as the existing tests do.
4. Git: in each repo create a branch `feat/multi-user-social-connect` from main and work there. Do NOT push, do NOT open PRs, do NOT touch main. Commits are allowed in small Conventional-Commit slices, and per the repos' rules they must contain NO AI/assistant attribution of any kind (no Co-Authored-By, no "Generated with"). Do not stage unrelated untracked files (.agents/, .playwright-mcp/, docs/postman/.postman, steps.ts, notes.ts).
5. Only edit inside D:\personal\projects\content-automation-systems. Do not start long-lived servers except local Postgres/Redis and, if needed for a quick check, one backend dev server which you stop afterwards. Do not run browsers.

QUALITY GATES (run and fix before finishing each phase)
- backend: npm run prisma:generate, npm run build (tsc), npm run check:fix, npm test (against local DB only). Add the E2E tests listed in section 8 of the audit (numbers 1-12) as each feature lands; existing suites (social-connections, connection-callback-redirect, publishing, publication-retry, execution-history) must keep passing.
- frontend: bun run lint, type-check (tsc --noEmit or next build if feasible), bun test.
- Update docs in the same steps: backend docs/data-model.md, docs/decisions.md (one entry per non-trivial decision), docs/credentials-setup-log.md (production setup notes), Postman collection for new endpoints, .env.example (new var names: LINKEDIN_API_VERSION, LINKEDIN_USE_POSTS_API, FACEBOOK_API_VERSION default bump); frontend docs/api-contract.md and docs/ui-spec.md.

DONE WHEN
All items in "Appendix B - Quick acceptance checklist" of the audit that are verifiable without live providers are satisfied by tests; everything builds and lints; docs updated; both repos have the work committed on feat/multi-user-social-connect (unpushed). Write a final report to D:\personal\projects\content-automation-systems\IMPLEMENTATION-REPORT.md listing: what was implemented per phase, files changed, migrations created (names), tests added and their results, anything skipped or blocked and why, the manual live-test steps the owner must still do (audit section 8 "Live" list), and the exact env vars the owner must set on Render/Vercel.
