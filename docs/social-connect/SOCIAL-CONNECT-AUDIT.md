# Social Connect — Audit v2 + Implementation Spec

**Project:** `content-automation-systems` (`backend/` Express 5 + Prisma 7 + Postgres + Redis/BullMQ, `frontend/` Next.js 16 + TanStack Query)
**Goal:** *Any* registered user can connect **their own** LinkedIn and Facebook (Pages) accounts in 2–3 clicks, with no developer portal, and publish to them. Today only the author can.
**Status of this document:** v2, 2026-12-09. Re-verified against the code, and the provider claims re-checked against official Meta and LinkedIn documentation (sources in Appendix A). **No application code has been changed.**
**Audience:** an engineer or AI coding agent that will implement this without further questions. Section 0 says how to work; sections 6–10 are the work.

Legend: **[CONFIRMED]** checked in code or official docs. **[CORRECTED]** my v1 was wrong or imprecise. **[UNCONFIRMED]** could not be confirmed from official pages — verify with a live test. **[DECISION]** needs the owner's choice (default given).

---

## 0. How to work in this repo (read before touching code)

Backend rules (`backend/CLAUDE.md`, all binding):
- Flow is `route → middleware(auth, validateRequest) → controller → service → lib/prisma`. Never skip a layer. Guards at the **route**; services assume authorized, validated input.
- Env only through `src/app/config/index.ts`. Responses only via `sendResponse`. Throw `AppError`, wrapped by `catchAsync`. Prisma only via `lib/prisma`.
- Secrets never leave the server. Tokens encrypted with `lib/crypto` (AES-256-GCM). Ownership: always scope by `req.user.userId`.
- Follow `docs/data-model.md`. **Any schema change must also update `docs/data-model.md`** (§4.4 `social_connections`, §4.7/4.8 publications/attempts, Appendix A enums) **and log the decision in `docs/decisions.md`** (problem → choice → why) in the same change.
- Tests: Vitest + Supertest, one E2E file per module in `tests/e2e/`, real Postgres + Redis, no mocks of our own code; tests create their own users and clean up by exact email/id (`tests/helpers`). Provider HTTP calls are the only thing faked (see `registerPublisher`, and `ConnectionService.storeConnection` for seeding).
- Commands: `npm run prisma:generate` after schema edits, `npm run prisma:migrate`, `npm test`, `npm run check:fix` (Biome). Generated client in `src/generated/prisma` is gitignored.
- **Git:** the backend and frontend CLAUDE.md files forbid any AI attribution (`Co-Authored-By`, "Generated with…") in commits/PRs/comments/docs, and require Conventional Commits, one responsibility per commit. Follow them.
- Frontend rules (`frontend/CLAUDE.md`): `component → hook (TanStack Query) → api function (ofetch) → backend`; reuse `reusable-ui-blocks` and `components/ui`; dark-only semantic tokens (no raw hex, no new accent); every async view has loading/empty/error states; no fake functionality; Biome; bun. **Next.js 16**: read the matching guide in `frontend/node_modules/next/dist/docs/` before using a Next API.
- Do not put real secrets in any file you commit (`.env.example` holds names only).

---

## 1. Executive summary

1. **The application code is already multi-user. It is not coupled to the author.** Connect state is bound to `userId`, connections are stored per `[userId, platformId]`, publishing resolves *that user's* connection, tokens are encrypted per row, every route is owner-scoped. There is no hardcoded account, Page id or "author" check anywhere. **[CONFIRMED]** — do not rewrite this; extend it.
2. **Why only you can connect is provider-side configuration, in this order of likelihood:**
   - **RC1 — Meta access level.** Only users with a role on the app (admin/developer/tester) can grant permissions while the app has Standard Access / Development mode. Everyone else is blocked by Facebook before our code runs. Fix = Advanced Access via App Review + Business Verification. **[CONFIRMED]** official docs: *"Permissions with Standard Access can only be requested from app users who have a role on the requesting app."*
   - **RC2 — Localhost URLs.** `LINKEDIN_REDIRECT_URI`, `FACEBOOK_REDIRECT_URI`, `BACKEND_URL`, `FRONTEND_URL` in the local `.env` are all `http://localhost:…`, and your setup log registered the same URLs in both consoles. The production (Render + Vercel) environment must use real HTTPS URLs registered in both consoles. I could not see Render/Vercel env, so this is **an inference to check**, not a proven fact.
   - **RC3 — Facebook is Pages-only.** A user without a Facebook Page connects "successfully" and sees an empty list. **[CONFIRMED]** the official docs describe publishing only as a Page (`/{page_id}/feed` with a Page token); no personal-profile publishing exists (absence of an explicit prohibition on the page, but this has been Meta policy since 2018).
   - **RC4 — LinkedIn** self-serve products (`Sign In with LinkedIn using OpenID Connect`, `Share on LinkedIn`) are "Open Permissions" available without special approval. LinkedIn should therefore work for other members once the redirect URL is the production one. Whether *any* member can authorize, and whether Company-Page verification is required first, is **[UNCONFIRMED]** in the docs → test with a second LinkedIn account.
3. **Real code gaps** (they make failures undiagnosable and the UX non-developer-hostile): swallowed provider errors, no scope/permission verification, no expiry enforcement before publish, no token lifecycle job, no "no Page" guidance, single account per platform, legacy LinkedIn API, no legal/data-deletion/deauthorize endpoints, Graph API v21.0 retiring on 2027-01-21 (§3, **F-list**).
4. **What users will experience after the work:** Connect → provider consent → back in the app, connected. Facebook asks which Page(s). No Page → a clear "create a Page" card. Expiring/expired → badge + one-click Reconnect, and publish refuses up-front with a precise message.
5. **What you must do outside the code** (lead time is days to weeks — start now): Meta Business Verification + App Review for 3 permissions, privacy/terms/data-deletion URLs, production redirect URLs in both consoles, production env vars. Operator checklist in §9.

---

## 2. Verification ledger — what I re-checked and what changed from v1

| v1 claim | Result | Evidence |
|---|---|---|
| Code is per-user, not author-coupled | **CONFIRMED** | `connection.service.ts` (`storeConnection` upsert on `userId_platformId`, `startConnect` binds `{userId, platformKey}` to Redis state), `execution.service.ts` (connection looked up by `userId`+platform), no `requirePremium` on connections/publish (only on upcoming-features), `checkAuth` re-reads user from DB each request |
| Facebook app was in Development mode | **CONFIRMED + refined** | Setup log line "while it's in Development mode". Official docs: *Business-type apps have no app modes and rely exclusively on access levels*; consumer/use-case apps have Development/Live. **Action:** open the app dashboard and note the **app type** and whether a "Go live" button exists; the remedy (Advanced Access) is the same either way |
| Advanced Access needs App Review + Business Verification | **CONFIRMED** | *"Business Verification is required to get Advanced Access"*; *"must be approved on an individual permission and feature basis through App Review"*; *"All Page-related Permissions and Features require approval through the App Review process before your app can use them when your app goes live"* |
| Privacy Policy + data-deletion URL are required to go Live | **CORRECTED** | Required to switch to Live per Basic Settings page: Display Name, Contact Email, **Terms of Service URL**, App Icon, Category, App Purpose. Privacy Policy and data-deletion are described but **not labeled required** on that page **[UNCONFIRMED]**. Treat both as required in practice (reviewers check them; Meta platform terms require them). |
| Facebook Page tokens "normally don't expire" | **CORRECTED** | Official: Page tokens *"have an expiration time"*; user long-lived tokens *"last about 60 days. Do not depend on these lifetimes."* Whether a Page token derived from a long-lived user token expires is **[UNCONFIRMED]**. **Design consequence:** never assume non-expiring; read `expires_at` / `data_access_expires_at` from `debug_token` and store them. |
| Password-change invalidates Page tokens | **UNCONFIRMED** | Docs only say tokens can be invalidated "for other reasons". Handle by error code (190) at publish time. |
| Graph API `v21.0` is fine | **CORRECTED (new finding)** | Changelog: v21.0 *"Available Until January 21, 2027"* (≈6 weeks from today). Latest is **v27.0** (introduced 2026-11-04). Rule: a version is unusable 2 years after the next version ships; calls then default to the next oldest usable version (silent behavior change). **Bump `FACEBOOK_API_VERSION` to a current version (recommend v25.0–v27.0; re-test) now.** |
| LinkedIn tokens last 60 days; no refresh for self-serve | **CONFIRMED** | *"all access tokens are issued with a 60-day lifespan"*; programmatic refresh tokens only for *"approved Marketing Developer Platform partners"*. Self-serve = re-authorize. |
| `ugcPosts` is legacy; use Posts API | **CONFIRMED (softened)** | *"The Posts API replaces the ugcPosts API."* Explicit deprecation/sunset date for `ugcPosts` and `/v2/assets` **[UNCONFIRMED]**. Posts API needs headers `Linkedin-Version: YYYYMM` and `X-Restli-Protocol-Version: 2.0.0`. Images: `POST /rest/images?action=initializeUpload`. |
| LinkedIn API version | **NEW** | Latest `202611`. Versions are supported ≥ 1 year. `202511` already sunset (2026-11-16); `202601` sunsets **2027-01-15**; `202602…202611` active. Make the version a config value, default `202611`, and schedule a yearly bump. |
| Any LinkedIn member can authorize a self-serve app | **UNCONFIRMED** | "Open Permissions … available to all developers without special approval" is about the developer getting the product, not about who can authorize. No app-role restriction is documented. **Test with a second account.** |
| Company-Page association must be verified | **UNCONFIRMED** | Not in the docs read (portal pages need login). Check in the LinkedIn dev portal Settings tab. |
| localhost redirect URLs | **NOTE** | LinkedIn docs say HTTPS, but your setup log shows localhost worked in practice. Production must be HTTPS. Multiple redirect URLs per app are allowed (implied: *"must match one of the Redirect URLs"*). |
| LinkedIn member posting limits | **PARTIAL** | Legacy Share page: member 150 req/day, app 100,000/day; applicability to Posts API **[UNCONFIRMED]**. Per-app limits visible in the portal Analytics tab. Plan for HTTP 429 → friendly retry. |
| Facebook Login for Business (config_id) is recommended | **CONFIRMED** | *"preferred … for tech providers building integrations with Meta's business tools"*; `config_id` replaces `scope`. Requires Business-type app. Whether the "Manage everything on your Page" use case maps to a configuration is **[UNCONFIRMED]**. **Decision:** keep classic Facebook Login (works today) in phase 1; evaluate Login for Business as a later spike (§7.6). |
| Google login exists | **CONFIRMED not implemented** | `AuthProvider.GOOGLE` enum + `googleClient` exist; `auth.route.ts` has no Google route. Out of scope here (see §7.8). |
| **NEW:** deauthorize callback is missing | New | When a user removes the app in Facebook settings, our stored tokens die silently. Meta supports a *Deauthorize Callback URL* and a *Data Deletion Request URL* (both receive a signed request). Implement both (§6.7). |

---

## 3. Current implementation (verified map)

```
Connect:    GET  /api/v1/connections/:platform/connect        auth()          → { authUrl }
Callback:   GET  /api/v1/connections/:platform/callback       no auth         (user resolved from Redis state)
            browser nav  → 302 {FRONTEND_URL}/connections?connected=<key> | ?select=facebook | ?error=cancelled|invalid-state|failed
            fetch/XHR    → JSON (used by tests/Postman and the frontend /connections/callback/[platform] page)
List:       GET  /api/v1/connections                          auth()
FB pages:   GET  /api/v1/connections/facebook/pages           auth()          (Redis stash fb-page-selection:<userId>, TTL 10 min)
            POST /api/v1/connections/facebook/select-page     auth() {pageId}
Disconnect: DELETE /api/v1/connections/:platform              auth()          (hard delete)
Publish:    POST /api/v1/posts/:id/publish {platformKeys[]}   auth()          → execution+publications → BullMQ → runPublication → publisher
Retry:      per publication / per execution (rebinds to the user's CURRENT connection)
```

Files (backend `src/app/module/…`):
- `connection/connection.{route,controller,service,utils,constant,interface,validation}.ts`
- `connection/connectors/{facebook,linkedin,index}.connector.ts` — `ISocialConnector { key, buildAuthUrl(state), handleCallback(code) → {kind:"connection"} | {kind:"select-page"} }`, registry by `platform.key`.
- `execution/execution.{service,worker}.ts`, `execution/publishers/{facebook,linkedin,index,publisher.interface}.ts` — `SocialPublisher { key, publish(content, imageUrl, connection) }`.
- `lib/{crypto,redis,queue,cron}.ts`, `utils/{audit,seed}.ts`, `config/index.ts`.
- Prisma (`prisma/schema/*.prisma`): `socialConnection`, `platform`, `publishing` (Execution/Publication/PublicationAttempt), `user`, `account`, `enums`.

Facebook scopes today: `pages_show_list,pages_manage_posts,pages_read_engagement`. LinkedIn: `openid profile w_member_social`. Facebook flow: code → short token → long-lived user token → `/me/accounts` (Pages + per-Page tokens) → 1 Page = auto-store; ≥2 = stash in Redis and show picker; **0 = stash empty list**.
LinkedIn flow: code → access token (60 d) → `/v2/userinfo` (`sub`, `name`) → store; publish as `urn:li:person:{sub}` via `/v2/ugcPosts`.

Frontend: `src/api/connection.api.ts`, `src/hooks/connection.hook.ts`, `src/components/modules/connections/{ConnectionsPage,PlatformCard,FacebookPagePicker,OAuthErrorBanner,OAuthCallbackHandler}.tsx`, `src/app/(dashboard)/connections/{page,callback/[platform]/page}.tsx`, `src/components/modules/executions/PublishPanel.tsx`, `src/types/connection.type.ts`. Production uses a Next rewrite (`API_PROXY_TARGET`) so auth cookies are first-party.

Deployment seen in docs: frontend on Vercel, backend `https://content-automation-backend-jwpw.onrender.com`. Auth cookies `SameSite=None; Secure` in production; CORS allows exactly one origin (`FRONTEND_URL`).

---

## 4. Findings (ranked)

| ID | Sev | Finding | Where |
|---|---|---|---|
| RC1 | **Blocker (config)** | Meta Standard Access → only app-role users can grant permissions | Meta dashboard |
| RC2 | **Blocker (config)** | Redirect URIs / FRONTEND_URL / BACKEND_URL are localhost; must be production HTTPS in env and both consoles | `.env`, consoles, Render/Vercel env |
| RC3 | **Blocker (product)** | Facebook publishes to Pages only; zero-Page users get an empty, unexplained state | `facebook.connector.ts`, `FacebookPagePicker.tsx` (empty branch ≈ line 235) |
| F1 | High | Provider errors discarded; every failure becomes `?error=failed` → unsupportable | connectors, `connection.controller.ts` (`redirectCallbackToFrontend`), `OAuthErrorBanner.tsx` |
| F2 | High | No verification of **granted** permissions/scopes after consent (Facebook lets users untick; stored connection may be unable to post) | connectors |
| F3 | High | `execution.service.ts` publish only checks the row exists; `EXPIRED` connections are enqueued and fail inside the worker | `execution.service.ts` (target loop), `connection.service.ts` (`toPublicConnection` derives EXPIRED but nothing enforces it) |
| F4 | High | Graph API `v21.0` pinned; unusable after 2027-01-21 | `config/index.ts` default, `.env` |
| F5 | High | No token lifecycle: `cron.ts` is an empty placeholder; no proactive expiry/revocation detection; no reminders | `lib/cron.ts` |
| F6 | High | No deauthorize / data-deletion endpoints (Meta requires data deletion; deauth keeps DB truthful) | new |
| F7 | Med | One connection per `(userId, platformId)`; reconnect **replaces**; blocks multiple Pages/agency use | `socialConnection.prisma`, `storeConnection`, `execution.service` |
| F8 | Med | LinkedIn publisher uses legacy `/v2/ugcPosts` + `/v2/assets` | `linkedin.publisher.ts` |
| F9 | Med | Compliance pages missing (privacy, terms, data deletion) → blocks Meta review/Live | frontend public routes |
| F10 | Med | Worker maps all failures to a string; no `errorCode`, so UI can't offer "Reconnect" vs "Retry" and statuses never flip to EXPIRED/REVOKED | `execution.worker.ts`, `publication_attempts` |
| F11 | Low | Facebook Page stash keyed only by `userId` (two tabs collide) | `connection.constant.ts` |
| F12 | Low | Frontend has two callback paths (backend 302 + `/connections/callback/[platform]` fetch page) | frontend |
| F13 | Low | No audit entry on connect/reconnect/expire (only disconnect) | `connection.controller.ts` |
| F14 | Low | Scopes hardcoded in connectors, not centralized | connectors |
| F15 | Low | `scripts/seed-demo-connections.ts` writes dummy tokens; must never run in prod | scripts |
| F16 | Info | Google login advertised but not implemented | auth |

**Not a problem (checked):** premium gating does not apply to connect/publish; email-verified/blocked users are enforced in `checkAuth`; OAuth `state` is single-use, 32 random bytes, TTL 10 min, bound to user+platform; tokens are encrypted and never serialized; callback redirect target is built only from config + fixed codes (no open redirect); CORS/cookies in production are consistent with the rewrite proxy.

### Symptom → cause table (use during the first live test)
| What the second user sees | Cause |
|---|---|
| Facebook dialog: app not active / feature unavailable / "can't load URL" / permission not available | RC1 (Standard Access, not a role user) |
| Browser lands on `localhost:5000…` "site can't be reached" | RC2 |
| LinkedIn: "redirect_uri doesn't match" | RC2 (production callback URL not added in LinkedIn Auth tab) |
| Returns to `/connections?select=facebook` with an empty list | RC3 (no Page) |
| `/connections?error=failed` | Check Render logs; after G2 the code will say exactly which |
| `/connections?error=invalid-state` | state expired (>10 min) or Redis flushed/down |

---

## 5. Target design (decisions)

**D1 [keep]** Keep the connector/publisher registry architecture and `platform.key` dispatch. Add capability methods; do not replace them.
**D2 [keep]** Callback stays on the backend at a fixed registered URL; user resolved from `state`, not cookies. Cookie-independent, works cross-site.
**D3 [DECISION, default YES]** Allow **multiple connections per user per platform** (distinct `platformAccountId`), with an `isDefault`. Needed for people with several Pages. If you want MVP-only, skip migration M2's unique-constraint change but still add M1 columns.
**D4 [DECISION, default: classic Facebook Login now, Login for Business later]** Keep `dialog/oauth` + `scope` in phase 1.
**D5 [keep]** Hard-delete tokens on disconnect (privacy/data deletion); history survives via publication snapshot.
**D6** A connection has an explicit **status** (`ACTIVE | EXPIRING | EXPIRED | REVOKED | ERROR`) plus `grantedScopes`, `lastCheckedAt`, `lastErrorCode`. Status is *stored* (set by callback, cron, worker) and *effective status* is computed on read (`expiresAt < now` ⇒ EXPIRED).
**D7** Every provider failure maps to a **closed vocabulary of error codes** (below). Codes go to URLs/UI; raw provider bodies go only to redacted server logs.
**D8** Publishing is refused **before enqueue** if the chosen connection is not publishable (EXPIRED/REVOKED/ERROR/missing scope/no account id).
**D9** Use separate provider apps per environment: keep the current apps as **DEV** (testers, localhost redirects), create **PROD** apps (production redirect URLs, goes through review). Env vars differ per environment; code identical.
**D10** Facebook "personal profile" is not offered. UX says so and offers "Create a Page".

### Error-code vocabulary (shared backend/frontend)
`cancelled` · `invalid-state` · `permission-denied` (user unticked/denied a required permission) · `no-pages` · `app-not-authorized` (Meta access level / role / app not live; LinkedIn app not allowed) · `provider-unavailable` (5xx/429/network) · `token-exchange-failed` · `account-in-use` (this provider account is already connected to another user — see D11) · `failed` (unknown; logged).

**D11 [DECISION, default: block]** Should one Facebook Page / LinkedIn member be connectable by two different users? Default **block** with `account-in-use`, enforced by a DB unique on `(platformId, platformAccountId)`. Reason: prevents two tenants publishing as the same identity and simplifies data-deletion. Trade-off: a shared team Page can only be linked by one user. (If you prefer to allow it, drop that unique; everything else works.)

---

## 6. Backend implementation spec

### 6.1 Prisma schema changes (additive; `docs/data-model.md` §4.4/§4.7/§4.8 + Appendix A must be updated)

```prisma
enum ConnectionStatus {
  ACTIVE
  EXPIRING   // < 7 days left (LinkedIn) or provider says expiring
  EXPIRED
  REVOKED    // user removed the app / deauthorize callback / provider 190 subcode 458
  ERROR      // verification failed for another reason (see lastErrorCode)
}

enum ConnectionAccountType { PROFILE PAGE ORGANIZATION }

model SocialConnection {
  id                  String                @id @default(uuid())
  userId              String
  platformId          String
  platformAccountId   String?
  platformAccountName String?
  accountType         ConnectionAccountType @default(PROFILE)
  accessToken         String                // encrypted
  refreshToken        String?               // encrypted (unused for self-serve LinkedIn)
  expiresAt           DateTime?
  grantedScopes       String[]              @default([])
  status              ConnectionStatus      @default(ACTIVE)
  lastCheckedAt       DateTime?
  lastErrorCode       String?               // closed vocabulary only, never provider text
  isDefault           Boolean               @default(false)
  metadata            Json?                 // FB: { userTokenExpiresAt, dataAccessExpiresAt, category }
  createdAt           DateTime              @default(now())
  updatedAt           DateTime              @updatedAt

  user         User          @relation(fields: [userId], references: [id], onDelete: Cascade)
  platform     Platform      @relation(fields: [platformId], references: [id])
  publications Publication[]

  @@unique([userId, platformId, platformAccountId])      // replaces @@unique([userId, platformId])  (D3)
  @@unique([platformId, platformAccountId])              // D11 (omit if you allow shared accounts)
  @@index([userId, platformId])
  @@index([status, expiresAt])                            // cron scans
  @@map("social_connections")
}

model PublicationAttempt {
  // add:
  errorCode String?   // closed vocabulary: token-expired | token-revoked | permission-missing | rate-limited | provider-error | content-rejected | no-account | unknown
}
```

Migration plan (two migrations, safe for existing rows):
- **M1** `connection_status_and_scopes`: add enums + columns with defaults (`status=ACTIVE`, `grantedScopes={}`, `accountType`: set `PAGE` where platform key is `facebook`, else `PROFILE`; `isDefault=true` for all existing rows since each is currently the only one). Add `PublicationAttempt.errorCode`.
- **M2** `multi_account_unique`: drop `social_connections_userId_platformId_key`, create the new uniques. Existing rows have `platformAccountId` already; if any is NULL, backfill with `'legacy:'||id` first (a Postgres unique treats NULLs as distinct, so NULL ids would silently bypass uniqueness — avoid by making `platformAccountId` effectively required for new rows).
- Run `npm run prisma:migrate`; verify with `psql`/Prisma Studio; never edit applied migrations.

### 6.2 Config (`src/app/config/index.ts`) — add, read only here
`linkedin_api_version` (`LINKEDIN_API_VERSION`, default `"202611"`), `facebook_api_version` default bumped (`FACEBOOK_API_VERSION`, e.g. `v25.0`; verify the version you pick is listed as available), `facebook_deauthorize_enabled` not needed. Startup guard (in `server.ts` after config load): if `NODE_ENV==="production"` and any of `BACKEND_URL`, `FRONTEND_URL`, `*_REDIRECT_URI` contains `localhost` or doesn't start with `https://`, **log a loud warning** (do not crash). Derive redirect URIs from `BACKEND_URL` when the specific env is absent: `${BACKEND_URL}/api/v1/connections/${platform}/callback`, so there is one source of truth.
CORS: allow a comma-separated `FRONTEND_URL` list (parse in config) so staging/preview origins can be added without code change.

### 6.3 Connector interface (extend `connection.interface.ts`)

```ts
export type ConnectionErrorCode =
  | "cancelled" | "invalid-state" | "permission-denied" | "no-pages" | "app-not-authorized"
  | "provider-unavailable" | "token-exchange-failed" | "account-in-use" | "failed";

export class ConnectorError extends AppError {           // like OAuthCallbackError; code is private+getter
  constructor(status: number, message: string, readonly code: ConnectionErrorCode, readonly logDetail?: unknown) {}
}

export interface IVerifyResult {
  ok: boolean;
  scopes: string[];            // what the provider actually granted
  expiresAt?: Date | null;
  accountId?: string; accountName?: string;
  errorCode?: ConnectionErrorCode | "token-expired" | "token-revoked";
}

export interface ISocialConnector {
  key: string;
  requiredScopes: string[];                                  // single source of truth (F14)
  buildAuthUrl(state: string, opts?: { reconnect?: boolean }): string;
  handleCallback(code: string): Promise<ICallbackResult>;    // must call verify() and throw ConnectorError on missing required scope
  verify(accessTokenPlain: string, ctx: { accountId?: string }): Promise<IVerifyResult>;   // used by callback, cron, /check
}
```

Helper `redactForLog(obj)`: removes `access_token`, `code`, `client_secret`, `Authorization`, `fb_exchange_token`, `refresh_token` keys and long base64-ish strings before `console.error`. Use it in every connector error path. **Never** log tokens, the authorization code, or full Authorization headers.

### 6.4 Facebook connector (`facebook.connector.ts`)

1. `buildAuthUrl`: same as today; keep `response_type=code`, scopes from `requiredScopes = ["pages_show_list","pages_manage_posts","pages_read_engagement"]`. Optionally add `auth_type=rerequest` when `opts.reconnect` so previously declined permissions are asked again.
2. `handleCallback(code)`: exchange (short → long-lived) as today, but on non-OK read the JSON body `{ error: { message, type, code, error_subcode } }`, `redactForLog` it, and throw `ConnectorError`:
   - Meta `code 190` / any "not authorized/role" error text → `app-not-authorized`
   - network/5xx/`code 1,2,4,17,32,613` → `provider-unavailable`
   - else `token-exchange-failed`.
3. **Verify granted scopes before listing Pages:** `GET /me/permissions?access_token=<user token>` → `{data:[{permission,status:"granted"|"declined"}]}`. If any `requiredScopes` is not `granted` → throw `permission-denied` (nothing stored).
4. List Pages `GET /me/accounts?fields=id,name,access_token,category,tasks&limit=100` (follow `paging.next`; today only the first page is read). Keep only Pages whose `tasks` include `CREATE_CONTENT` (or `MANAGE`) when `tasks` is returned; otherwise keep all.
5. Zero Pages → **do not stash and do not pretend success**: return `{kind:"select-page", pages:[]}`, but the controller redirects with `?error=no-pages` (frontend shows the "Create a Page" card). Service must not write the stash for an empty list.
6. For each selected Page, call `debug_token` to capture expiry: `GET /debug_token?input_token=<page token>&access_token=<APP_ID>|<APP_SECRET>` → store `expiresAt` (from `expires_at`, `0` = none), and put `data_access_expires_at` into `metadata`. Treat 0 as null expiry but still run the lifecycle job.
7. `verify(token, {accountId})`: `GET /debug_token`; ok if `is_valid`, scopes ⊇ required, and `granular_scopes` for `pages_manage_posts` include `accountId` in `target_ids` (when present). Map invalid to `token-expired` (error_subcode 463/467) or `token-revoked` (458/460).
8. Bump API version via config (F4). Make no other behavior change to the two-step flow.

### 6.5 LinkedIn connector and publisher

Connector: keep OIDC userinfo. After token exchange read the response `scope` field (space/comma separated) and require `w_member_social`; missing ⇒ `permission-denied`. Store `grantedScopes`. Add `requiredScopes = ["openid","profile","w_member_social"]`. Map LinkedIn token endpoint errors: `invalid_request`/`redirect_uri` mismatch → `token-exchange-failed` and log the redacted body (the redirect mismatch is the RC2 symptom, log it distinctly); `access_denied`/`user_cancelled_*` already map to `cancelled`.
`verify`: call `GET https://api.linkedin.com/v2/userinfo`; 401 ⇒ `token-expired`; 200 ⇒ ok. (Cheap, no scope introspection endpoint for self-serve; `expiresAt` comes from storage.)

Publisher migration (F8) — replace `ugcPosts` with the Posts API. **Gate behind a config flag `LINKEDIN_USE_POSTS_API` (default true after a live test on a second account), keeping the old path for one release.**
```
POST https://api.linkedin.com/rest/posts
Headers: Authorization: Bearer <token>
         Linkedin-Version: ${config.linkedin_api_version}     // e.g. 202611
         X-Restli-Protocol-Version: 2.0.0
         Content-Type: application/json
Body (text):  { "author":"urn:li:person:<sub>",
                "commentary":"<text>",
                "visibility":"PUBLIC",
                "distribution":{"feedDistribution":"MAIN_FEED","targetEntities":[],"thirdPartyDistributionChannels":[]},
                "lifecycleState":"PUBLISHED","isReshareDisabledByAuthor":false }
Body (image): add  "content":{"media":{"id":"urn:li:image:<id>"}}
Success: 201, post URN in response header  x-restli-id  → permalink https://www.linkedin.com/feed/update/<urn>
```
Image upload: `POST https://api.linkedin.com/rest/images?action=initializeUpload` body `{"initializeUploadRequest":{"owner":"urn:li:person:<sub>"}}` → `value.uploadUrl`, `value.image`; upload the bytes to `uploadUrl` (docs show a binary upload — use `PUT` with `Authorization`; confirm in the live test), then reference `value.image`. Notes: `w_member_social` is write-only (do not GET `/rest/images`); the Posts API docs show `urn:li:organization` in examples — **member-author creation must be proven by a live test [UNCONFIRMED]**; `commentary` uses LinkedIn "little text" format — reserved characters `| { } @ [ ] ( ) < > # \ * _ ~` may need escaping, add an `escapeLinkedInText()` and cover with unit tests [verify against the doc]. Map responses: 401 ⇒ `token-expired` (set connection EXPIRED), 403 ⇒ `permission-missing`, 429 ⇒ `rate-limited` (retryable), 422/400 ⇒ `content-rejected`, 5xx ⇒ `provider-error`.

### 6.6 Facebook publisher + worker error handling
Keep `/{pageId}/feed` and `/{pageId}/photos`. On non-OK read `{error:{code,error_subcode,message}}` (redacted log) and throw a typed `PublishError(errorCode, safeMessage)`: 190 + subcode 463/467 ⇒ `token-expired`; 190 + 458/460 ⇒ `token-revoked`; 200/10/299 ⇒ `permission-missing`; 4/17/32/613 ⇒ `rate-limited`; 368/506 ⇒ `content-rejected`; else `provider-error`.
Worker (`execution.worker.ts`, `runPublication`): on `PublishError` write `PublicationAttempt.errorCode`; for `token-expired` set `SocialConnection.status=EXPIRED`, for `token-revoked` set `REVOKED`, `lastErrorCode` accordingly, `lastCheckedAt=now`; never store raw provider text. `execution.service.retry*` already rebinds to the user's current connection; add: refuse retry (400, message "Reconnect <platform> first") if the current connection is not publishable.

### 6.7 New/changed endpoints (all under `/api/v1`)

| Method & path | Auth | Request | Response `data` | Notes |
|---|---|---|---|---|
| `GET /connections` | user | — | `Connection[]` | add fields below |
| `GET /connections/:platform/connect` | user | `?reconnect=<connectionId>` optional, `?returnTo=connections\|composer` (enum, not URL) | `{authUrl}` | state payload becomes `{userId, platformKey, connectionId?, returnTo}`; rate-limit 20/15 min/user |
| `GET /connections/:platform/callback` | none | provider query | 302 or JSON | on `ConnectorError` redirect `?error=<code>`; success `?connected=<key>&cid=<connectionId>`; FB multi-page `?select=facebook` |
| `GET /connections/facebook/pages` | user | — | `[{id,name,category?}]` | unchanged shape |
| `POST /connections/facebook/select-page` | user | `{pageIds:string[]}` (accept legacy `{pageId}`) | `Connection[]` | one row per Page; first becomes default if none; enforce D11 |
| `POST /connections/:id/check` | user, owner | — | `Connection` | runs `connector.verify`, updates status/lastCheckedAt; rate-limit 10/min |
| `PATCH /connections/:id` | user, owner | `{isDefault?:true}` | `Connection` | at most one default per `(userId, platformId)` (transaction) |
| `DELETE /connections/:id` | user, owner | — | `null` | by **id**; keep `DELETE /connections/:platform` for back-compat (deletes all of that user's connections for the platform) |
| `POST /posts/:id/publish` | user | `{ targets:[{platformKey, connectionId?}] }` (accept legacy `platformKeys`) | `Execution` | resolve connection by id (must belong to user) or the platform default; **reject before enqueue** if not publishable: 400 with `{code:"CONNECTION_EXPIRED"\|"CONNECTION_REVOKED"\|"CONNECTION_MISSING"\|"PERMISSION_MISSING", platformKey}` |
| `POST /legal/facebook/deauthorize` | Meta `signed_request` | form `signed_request` | `200 {}` | verify HMAC-SHA256 with the app secret; mark that user's Facebook connections `REVOKED` |
| `POST /legal/facebook/data-deletion` | Meta `signed_request` | form `signed_request` | `{ url, confirmation_code }` (Meta-required JSON, **not** the `sendResponse` envelope) | hard-delete tokens for the FB user id, create a deletion record, `url` → frontend `/data-deletion?code=` status page |
| `GET /legal/data-deletion/:code` | none | — | `{status}` | status page data |

Public `Connection` shape (never tokens):
```json
{ "id":"uuid", "platform":{"key":"facebook","name":"Facebook Page"}, "accountType":"PAGE",
  "platformAccountName":"My Studio", "status":"ACTIVE", "effectiveStatus":"ACTIVE",
  "expiresAt":null, "daysLeft":null, "grantedScopes":["pages_manage_posts","pages_show_list","pages_read_engagement"],
  "isDefault":true, "lastCheckedAt":"…", "lastErrorCode":null, "createdAt":"…" }
```
`effectiveStatus` = `EXPIRED` if `expiresAt < now`, else `EXPIRING` if < 7 days, else stored `status`. Add `isPublishable(connection)` util (single place) used by service, worker and UI payload.

Audit (`utils/audit.ts`): add actions `CONNECTION_CONNECTED`, `CONNECTION_RECONNECTED`, `CONNECTION_EXPIRED`, `CONNECTION_REVOKED`, `CONNECTION_DELETED_BY_PROVIDER` (best-effort, never throw).

### 6.8 Token lifecycle job (`lib/cron.ts`, register from `server.ts`)
Daily (and on boot, once): select connections with `status IN (ACTIVE, EXPIRING)`; set `EXPIRED` if `expiresAt < now`; set `EXPIRING` if `< 7 days`; for `ACTIVE` rows older than 24 h since `lastCheckedAt` call `connector.verify` (batch ≤ 50 per run, sequential, with backoff on `provider-unavailable`); on first transition into `EXPIRING`/`EXPIRED`/`REVOKED` send an email via `renderEmailTemplate("reconnect-needed", …)` (new EJS template in `templates/emails/`, with a link to `${FRONTEND_URL}/connections`). Email failures are logged, never thrown. Use a Redis lock (`SET NX EX`) so multiple Render instances don't double-run.

### 6.9 Facebook Page selection stash (F11, optional)
Key by `fb-page-selection:<userId>:<sid>` where `sid` is a random 16-byte id returned as `?select=facebook&sid=…`; the endpoints require auth and verify the stash belongs to `req.user`. TTL 10 min as today.

### 6.10 Docs to update in the same PRs
`docs/data-model.md` (§4.4, §4.7–4.8, Appendix A), `docs/decisions.md` (D1–D11 above: one entry per non-trivial choice), `docs/credentials-setup-log.md` (new production setup + the learnings in this report), Postman collection (new endpoints), `README` env table, `.env.example` (names only).

---

## 7. Frontend implementation spec

7.1 **Types/API/hooks** (`types/connection.type.ts`, `api/connection.api.ts`, `hooks/connection.hook.ts`): add fields from the new `Connection` shape; `checkConnection(id)`, `setDefaultConnection(id)`, `disconnectById(id)`, `startConnection(platform, {reconnectId?, returnTo?})`, `selectFacebookPages(ids)`. Keep query keys; invalidate `["connections"]` after mutations. `OAuthErrorCode` expands to the §5 vocabulary.

7.2 **`ConnectionsPage` / `PlatformCard`**: list **all** connections per platform; per-connection row: account name + type chip (Page/Profile), status badge (Connected / Expiring in N days / Expired / Disconnected by provider / Needs attention), default marker, actions: *Reconnect* (when not ACTIVE), *Check now*, *Make default*, *Disconnect*. "Connect another Page/account" button when ≥1 exists. Use existing `BaseButton`, badges, skeletons; semantic tokens only.

7.3 **`OAuthErrorBanner`** copy per code (plain language, no jargon):
- `permission-denied`: "You didn't allow all the permissions we need to post for you. Try again and keep every box ticked."
- `no-pages`: "We couldn't find a Facebook Page you manage." + card (7.4).
- `app-not-authorized`: "Facebook/LinkedIn isn't open to your account yet. We're finishing platform approval — please contact support." (shown only while RC1 is open; remove after approval)
- `provider-unavailable`: "The platform didn't respond. Try again in a minute."
- `account-in-use`: "That account is already connected to another user."
- `token-exchange-failed` / `failed`: generic + "If this keeps happening contact support" (+ error id from the redirect if you add one).

7.4 **`FacebookPagePicker`**: multi-select checkboxes, shows category. **Empty state** card: heading "Facebook only lets apps post to Pages, not personal profiles", 3 short steps ("Create a Page (2 min) → come back → Check again"), link to `https://www.facebook.com/pages/create`, and a **Check again** button that restarts connect (`reconnect` with `auth_type=rerequest`). 

7.5 **Publish**: `PublishPanel`/`TargetPlatforms` — for each platform show the chosen connection (dropdown when several), disable targets whose effective status isn't ACTIVE/EXPIRING with an inline "Reconnect" link; surface the backend `CONNECTION_*` codes from 400s. Executions detail: show `errorCode` with human text and a **Reconnect** CTA for `token-expired|token-revoked`, **Retry** for `rate-limited|provider-error`.

7.6 **Legal pages** (public, linked in `Footer`): `/privacy`, `/terms`, `/data-deletion` (explains how to delete data: disconnect in-app, or remove app in Facebook settings, or email) and `/data-deletion/status?code=`. Plain accurate text describing what the app stores (encrypted OAuth tokens, account id/name, posts) and why. These URLs go into the Meta/LinkedIn consoles.

7.7 **Callback path:** keep the backend 302 as the only production path; reduce `/connections/callback/[platform]` to a thin redirect/handler for programmatic use (or delete if unused after tests). Don't change `?connected/?select/?error` param names (existing tests rely on them) — only add codes and `cid`.

7.8 **Not in scope but related:** "Log in with Google/GitHub/Facebook" is a separate **auth** feature (adds `Account` rows, `provider=GOOGLE`, `providerAccountId=sub`; schema already supports it). Do not mix it with "Connect Facebook Page" — different permissions and a different Meta review path. Never reuse a login token for publishing.

7.9 **Facebook Login for Business spike (later, optional):** create a Business-type app + Configuration with the three permissions, then call the dialog with `config_id` instead of `scope`. Benefits: Meta's recommended flow for tech providers, cleaner consent. Do it only after phase 1 is live; the connector change is local (`buildAuthUrl`).

---

## 8. Test plan (extend `tests/e2e`; provider calls faked at the connector/publisher seam)

Add/extend (each test uses its own users; clean up by exact ids):
1. **Multi-tenant isolation:** user A and B each connect LinkedIn; lists are disjoint; B cannot `PATCH/DELETE/check` A's connection by id (404); A's state cannot be consumed by B.
2. **D11:** B tries to connect the same `platformAccountId` as A → `?error=account-in-use`, nothing stored.
3. **Permission verification:** fake connector returns missing `pages_manage_posts` → `?error=permission-denied`, no row.
4. **Zero Pages:** callback with `pages: []` → `?error=no-pages`, no stash written.
5. **Multiple Pages:** pick two → two rows, one default; publish with explicit `connectionId` uses that row; default used when omitted.
6. **Publish guard:** EXPIRED / REVOKED connection → 400 with `CONNECTION_*` before any execution row or job is created.
7. **Worker mapping:** publisher throws `token-expired` → attempt `errorCode`, connection status EXPIRED; `token-revoked` → REVOKED; `rate-limited` stays ACTIVE and is retryable.
8. **Cron:** seed connections with `expiresAt` in 3 days / past → statuses become EXPIRING / EXPIRED, one email attempted each (stub mailer), second run sends nothing.
9. **Deauthorize / data deletion:** valid HMAC signed_request → REVOKED / rows deleted + `{url, confirmation_code}`; tampered signature → 400.
10. **Redaction:** a connector error path never logs a token/code (spy on `console.error`, assert no known token substrings).
11. **LinkedIn publisher unit tests:** payload shape, headers (`Linkedin-Version`), text escaping, image flow ordering (init → upload → post).
12. Existing suites (`social-connections`, `connection-callback-redirect`, `publishing`, `publication-retry`) must still pass unchanged except where the legacy `platformKeys` body is intentionally kept compatible.
Frontend: component tests (bun) for `PlatformCard` status rendering, `FacebookPagePicker` empty state, `OAuthErrorBanner` code→copy; type-check and Biome clean.

**Live (manual, once per phase) — the only way to prove the real thing:** with the DEV apps, connect with (a) the author, (b) a non-developer account added as Facebook **Tester**, (c) a LinkedIn account that is not the author, (d) a Facebook account with **no Page**, (e) cancel consent, (f) untick a permission, (g) disconnect and confirm the row is gone, (h) publish text and image to both.

---

## 9. Operator checklist (credentials & consoles — you do this once; users never see it)

### 9.1 Do this today (no code, proves multi-user)
1. Meta dashboard → note **app type** and mode. App roles → add a second real Facebook account as **Tester**; the account accepts the invite; that account must administer a Page. Connect from the **deployed** app.
2. LinkedIn: in the LinkedIn Developer Portal add the **production** callback `https://<render-backend>/api/v1/connections/linkedin/callback` to Auth → Redirect URLs (keep localhost). Settings: confirm the Company Page association shows **Verified**. Connect with a second LinkedIn account on the deployed app and record the exact result.
3. Render env: set `BACKEND_URL`, `FRONTEND_URL`, `LINKEDIN_REDIRECT_URI`, `FACEBOOK_REDIRECT_URI` to production HTTPS values (see 9.4); add the production Facebook redirect to Meta → Facebook Login → Valid OAuth Redirect URIs.
4. Set `FACEBOOK_API_VERSION` to a current version (see F4) and re-test connect + publish.

### 9.2 Meta — go public (longest lead time, start immediately)
1. **Business Verification** (Meta Business Settings → Security Center): legal business name, address, documents, a website on your domain, phone/email verification. Link the app to the verified business portfolio. Required for Advanced Access.
2. Basic Settings: Display Name, Contact Email, **Terms of Service URL**, **Privacy Policy URL**, App Icon (no Facebook logo or "FB"/"Facebook" in it), Category, App Purpose, App Domains (frontend + backend domains), **User data deletion** URL = your data-deletion endpoint, **Deauthorize callback URL**.
3. Facebook Login → Valid OAuth Redirect URIs = production callback (exact string).
4. **App Review** → request Advanced Access for `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` (each needs: use-case text and a screencast showing login → permission dialog → choosing a Page → publishing a post → disconnect/delete). Provide reviewer test credentials (a test user that administers a test Page). Also complete the annual **Data Use Checkup** when prompted.
5. After approval: publish/go live (use-case apps) — do **not** go live before approval ("you should not switch to Live mode until all permissions … have been approved").
6. Recommended: keep the current app as **DEV**; create a separate **PROD** app for review (D9).

### 9.3 LinkedIn — go public
Products tab: `Sign In with LinkedIn using OpenID Connect` + `Share on LinkedIn` = Added. Auth tab: production HTTPS redirect URL(s). Settings: Company Page verified. No review is needed for these products; there is no daily-posting-limit doc, but watch the Analytics tab for rate-limit usage. Tokens are 60 days with no refresh → the Reconnect UX and expiry emails are the real "token management".

### 9.4 Environment matrix
| Var | Local dev | Production (Render) | Where used |
|---|---|---|---|
| `NODE_ENV` | `development` | `production` | cookies `Secure/None`, guards |
| `BACKEND_URL` | `http://localhost:5000` | `https://<render-backend>` | callbacks |
| `FRONTEND_URL` | `http://localhost:3000` | `https://<vercel-frontend>` (comma list allowed after §6.2) | CORS + post-callback redirect |
| `LINKEDIN_CLIENT_ID/SECRET` | DEV app | PROD app | |
| `LINKEDIN_REDIRECT_URI` | `…localhost…/callback` | `https://<render-backend>/api/v1/connections/linkedin/callback` | must equal console value |
| `LINKEDIN_API_VERSION` | `202611` | `202611` | new |
| `FACEBOOK_APP_ID/SECRET` | DEV app | PROD app | |
| `FACEBOOK_REDIRECT_URI` | `…localhost…/callback` | `https://<render-backend>/api/v1/connections/facebook/callback` | |
| `FACEBOOK_API_VERSION` | current (e.g. `v25.0`) | same | |
| `TOKEN_ENCRYPTION_KEY` | dev key | **generate once, never change** (changing makes every stored token undecryptable) | |
| `REDIS_*`, `DATABASE_URL`, SMTP, Cloudinary | existing | existing | OAuth state + BullMQ need Redis up |
Frontend (Vercel): `API_PROXY_TARGET=https://<render-backend>` (first-party cookies), `NEXT_PUBLIC_API_BASE_URL` pointing at the same-origin `/api/v1` proxy per `docs/frontend-architecture.md`.
Hygiene: rotate any secret that was ever pasted into chat/logs/screenshots; `.env.example` has names only; never commit `.env`.

---

## 10. Phases and PR breakdown

| Phase | Content | Needs | Done when |
|---|---|---|---|
| **P0** (no code) | §9.1 | consoles/env | second Tester + second LinkedIn account connect on the deployed app; results recorded in `docs/credentials-setup-log.md` |
| **P1** | G: config guard + derived redirect URIs; error vocabulary + `ConnectorError` + redaction; scope verification (FB `/me/permissions`, LI `scope`); zero-Page handling; FB API version bump; frontend banner/picker empty state; tests 3, 4, 10 | none | all failure modes show a specific message; no token ever logged |
| **P2** | Status model + M1 migration; `isPublishable`; publish guard (test 6); worker error mapping (test 7); `/check`; frontend badges/Reconnect/publish gating | M1 | EXPIRED/REVOKED never reach the queue; UI shows real status |
| **P3** | Legal pages + deauthorize/data-deletion endpoints (test 9); cron + email (test 8); audit actions; **start Meta Business Verification + App Review** | Meta wait | endpoints verified with Meta's test tool; review submitted |
| **P4** | M2 multi-account + D11 + select-many Pages + default; publish `targets`; LinkedIn Posts API behind flag (test 11) | M2 | tests 1, 2, 5 green; live LinkedIn Posts API publish proven |
| **P5** | Meta approved → Live; invite real users; remove `app-not-authorized` copy | external | non-role users connect and publish to a real Page |
| **P6 (opt.)** | Facebook Login for Business spike (§7.9); Google/GitHub login | | |

Suggested commit/PR slices per phase: schema+migration · config/guards · connectors · publishers/worker · endpoints · frontend types/api/hooks · frontend UI · tests · docs (decisions + data-model + setup log). One responsibility per commit.

---

## 11. Risks, open questions, and what I could not verify

- **RC1/RC2 are inferences** from your setup log and local `.env`; I had no access to the Meta/LinkedIn consoles or to Render/Vercel env. P0 settles it in under an hour — do P0 before anything else.
- **[UNCONFIRMED] list:** any-member LinkedIn authorization and Company-Page verification gate; Page-token expiry semantics; Privacy Policy/deletion as hard Live requirements; LinkedIn member-author Posts API creation example and image upload verb; `commentary` escaping set; whether "Manage everything on your Page" maps to a Login-for-Business configuration; LinkedIn Posts API per-member daily limits.
- **Owner decisions:** D3 (multi-account: default yes), D4 (FLfB later), D11 (block shared accounts: default yes), whether to create separate PROD provider apps (D9: recommended), and who the legal entity is for Business Verification (needed before P3 can finish).
- **Policy risk:** Meta may reject `pages_manage_posts` if the screencast doesn't show a real user-driven publish; plan the demo script (connect → compose → publish → see post on the Page → disconnect).
- **Operational:** Redis must be available for OAuth state; the Render free tier cold start can make the first callback slow — the existing frontend `ServerWaking` handling covers the XHR path, not the browser redirect; consider a keep-alive or a paid instance before inviting users.
- **Security checks to keep green:** open-redirect-free callback (fixed targets only), single-use state, owner-scoping on every new route (`:id` routes must filter by `userId`), no tokens in logs/URLs/responses, `signed_request` signature verification with timing-safe compare, rate limits on connect/check.

---

## Appendix A — Sources (official, read 2026-12-09)

Meta: access levels (https://developers.facebook.com/docs/graph-api/overview/access-levels), Business Verification (https://developers.facebook.com/documentation/development/release/business-verification), app modes (https://developers.facebook.com/documentation/development/build-and-test/app-modes), Pages API overview (https://developers.facebook.com/documentation/pages-api/overview), Pages posts (https://developers.facebook.com/docs/pages-api/posts), App Review intro (https://developers.facebook.com/docs/app-review/introduction), Basic settings (https://developers.facebook.com/docs/development/create-an-app/app-dashboard/basic-settings), going live (https://developers.facebook.com/docs/development/release/), access tokens (https://developers.facebook.com/docs/facebook-login/guides/access-tokens), Facebook Login for Business (https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business), Graph API versioning (https://developers.facebook.com/docs/graph-api/guides/versioning) and changelog (https://developers.facebook.com/docs/graph-api/changelog).
LinkedIn (learn.microsoft.com/en-us/linkedin): getting access (`shared/authentication/getting-access`), authorization code flow (`shared/authentication/authorization-code-flow`), programmatic refresh tokens (`shared/authentication/programmatic-refresh-tokens`), Sign in with LinkedIn v2 (`consumer/integrations/self-serve/sign-in-with-linkedin-v2`), Share on LinkedIn (`consumer/integrations/self-serve/share-on-linkedin`), Posts API (`marketing/community-management/shares/posts-api`), Images API (`marketing/community-management/shares/images-api`), content API migration guide (`marketing/community-management/contentapi-migration-guide`), versioning (`marketing/versioning`), version migrations table (`marketing/integrations/migrations`), rate limits (`shared/api-guide/concepts/rate-limits`).
Code evidence: see §3 file list; setup history: `backend/docs/credentials-setup-log.md`; decisions: `backend/docs/decisions.md`.

## Appendix B — Quick acceptance checklist for the finished feature
- [ ] A brand-new user (not the author, not an app tester after approval) connects LinkedIn in ≤ 3 clicks and publishes text + image.
- [ ] Same user connects Facebook, picks a Page, publishes text + image.
- [ ] A user with no Page gets the "create a Page" card; "Check again" works.
- [ ] Declining a permission, cancelling consent, expired state, and provider outage each show a distinct, plain-language message.
- [ ] EXPIRING/EXPIRED/REVOKED connections show badges + Reconnect; publish is blocked up-front with the platform named; an email is sent once on transition.
- [ ] Removing the app in Facebook settings marks the connection REVOKED (deauthorize callback); the data-deletion URL returns `{url, confirmation_code}`.
- [ ] No token, code or secret appears in any log, URL, response or `.env.example`.
- [ ] `npm test`, `npm run check`, frontend `bun test` + `bun run lint` are green; `docs/data-model.md`, `docs/decisions.md`, `docs/credentials-setup-log.md` updated.
