# B2 — BetterSMTP PR #1 prototype claims → REA validation matrix for resend.com

Builder 2, REA RESEND (task #162, Goal #16 milestone 3 prep). This file is the
validation checklist: every concrete Resend-like claim the bettersmtp prototype
makes, mapped to the evidence REA must capture on resend.com to confirm or refute it.

## Source and provenance

- Repo: `pdqrobinson/bettersmtp`, PR #1 "Add rebranded Better SMTP dashboard
  prototype (Bun, Hono, Vite, React)" — https://github.com/pdqrobinson/bettersmtp/pull/1
- PR base: `main` @ `8c4048111c001415af33e93f1f66493b0bdb26e5`.
- Brief range: `6b46b50dfa0651a897ad6f36712a9240b08a1b03` ("Add rebranded Better
  SMTP dashboard prototype") → `291264463a274c852af061013af343d9964bf40c`
  ("Update prototype: rebrand to Better Email with campaigns, automations and
  transactional sections"). **Matrix A is the tree at `2912644` (brief head)**,
  with 6b46b50→2912644 deltas flagged inline.
- **Head drift:** after this task was dispatched, a third PR commit landed:
  `4e9ad52c0281374e74400a6b4e57189eda3585e9` ("Add Better SMTP dashboard and API
  scaffold", +2312 lines, 40 files). **Matrix B covers `2912644..4e9ad52`** so the
  checklist stays complete against the live PR head. Matrix B claims supersede
  Matrix A where they conflict (e.g. `/v1/*` replaces the prototype's `/api/*`).
- Access used: Composio GitHub as `pdqrobinson` (ACTIVE, `list_connections`),
  cross-checked with `gh pr view 1` (same API objects: head/base SHAs, 53 files,
  +4114 at live head). No unauthenticated GitHub calls. No access blocker for B2.
- Captures of resend.com itself are B3's slice (`docs/study/resend-capture-plan.md`,
  plan only, no capture run in B2). Authenticated dashboard pages (domains, API
  keys, webhooks, usage) need an authorized Resend session — see base plan
  `docs/DASHBOARD-REA-RESEND-PLAN.md:123` @8c40481. Public pages need none.

## How to read this matrix

| Column | Meaning |
|---|---|
| Claim | What the prototype asserts a Resend-like product does. Wording is the prototype's, not verified fact. |
| Prototype evidence | Exact `path@sha:lines` in bettersmtp PR #1. `@2912` = 2912644, `@6b46` = 6b46b50, `@4e9a` = 4e9ad52. |
| Capture on resend.com | The REA evidence (page, UI text, network/API docs, flow) that confirms or refutes the claim. |
| Verdict | Left blank for the capture run: `CONFIRMED` / `REFUTED` / `PARTIAL` + evidence file/handle. |

Scope note: at `2912` the prototype is a *marketing + sandbox* demo positioning
itself "between MailerLite and Brevo" (`prototypes/rea-resend-dashboard/README.md@2912:3`),
originally informed by "a REA study of a public SaaS landing page" (`README.md@2912:5`).
Only the transactional core (HTTP API, SMTP, domains/DNS, webhooks/events, usage)
is a Resend claim. Campaigns/automations/audiences/forms claims (Section A7) are
prototype extensions: REA should capture their presence or absence on resend.com
so the plan can mark them out-of-scope rather than silently dropped.

## A. Matrix at brief head `2912644`

### A1. Transactional HTTP API — sending surface

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A1.1 | Send one email via `POST /v1/emails` with `from`, `to[]`, `subject`, `html` | `src/client/data.ts@2912:23-37` (Transactional API snippet to `https://api.betteremail.app/v1/emails`) | API docs / dashboard "send email" docs: endpoint, method, required fields; capture request example verbatim | PARTIAL (see E-A1.1) |
| A1.2 | `from` is a display-name + address string (`"Better Email <hello@betteremail.app>"`) | `data.ts@2912:32`; also `:7` | Docs: `from` format accepted; whether display name is supported | |
| A1.3 | `to` accepts an array of addresses | `data.ts@2912:33` (`["delivered@betteremail.app"]`); server accepts single string only (`src/server/index.ts@2912:108`) | Docs: `to` single vs array; max recipients per send | PARTIAL (see E-A1.3) |
| A1.4 | Send returns an id + the message record, HTTP 201 | `server/index.ts@2912:138` (`{id, data: record}, 201`); id shape `be_<8 hex>` `:114` | Docs/example response: status code, response fields (`id`?), envelope shape | PARTIAL (see E-A1.4) |
| A1.5 | Invalid recipient is rejected synchronously, HTTP 400 with `error` | `server/index.ts@2912:108-110`; test `tests/server.test.ts@2912:31-38` | Docs: validation errors / error envelope; capture one real 4xx body if session allows | |
| A1.6 | `subject` and `from` have server defaults when omitted | `server/index.ts@2912:111-112` | Docs: are `from`/`subject` required? (Defaults are prototype-only behaviour — likely REFUTED) | |
| A1.7 | List sent emails: `GET /api/emails` → `{data: [...]}` | `server/index.ts@2912:104`; client fetch `src/client/App.tsx@2912:77-81` | Dashboard Emails/logs page + API docs: list endpoint, pagination/filter params | |
| A1.8 | Email record fields: `id, from, to, subject, status, createdAt, latencyMs` | `server/index.ts@2912:5-13`; rendered in log `App.tsx@2912:506-517` | Email detail view: which fields exist (timestamps, latency?); capture field labels verbatim | |
| A1.9 | Send is near-real-time (latency 90–180 ms claimed by mock) | `server/index.ts@2912:124` (`90 + random*90`) | Docs/marketing latency claims; any published performance numbers. Treat ms values as mock, capture only if Resend publishes its own | |
| A1.10 | Template send by name + variables: `POST /v1/emails {template, variables}` | `data.ts@2912:93-97` (Order Receipt template code) | Docs: does the send API accept `template`/`variables`, or are templates a separate product? Capture template feature surface | |

### A2. Auth and credentials

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A2.1 | API auth is `Authorization: Bearer <key>` | `data.ts@2912:28` (`Bearer ${BETTER_EMAIL_KEY}`) | API docs auth section: header name/scheme verbatim; capture key format shown in dashboard (redacted) | CONFIRMED (see E-A2.1) |
| A2.2 | One env-var style key per workspace/app (`BETTER_EMAIL_KEY`) | `data.ts@2912:28` | Dashboard API-keys page: how many keys, naming, env-var guidance in docs snippets | PARTIAL (see E-A2.2) |
| A2.3 | API key management UI exists (create/list/revoke, show-once secret) | **Not present at 2912** — no key UI or endpoint in `server/index.ts@2912` (full route list `:95-168`); only the Bearer snippet. Present later, see B2.x | Dashboard API Keys page: create flow, show-once behaviour, prefix display, revoke/delete, scopes if any. Absence at 2912 = capture gap to fill | |
| A2.4 | Login / "Start free" entry points in nav | `App.tsx@2912:135-136`, `:571-573` | Landing page nav: exact CTA labels and auth entry (capture header + hero) | PARTIAL (see E-A2.4) |

### A3. SMTP relay

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A3.1 | SMTP submission exists alongside HTTP API | `data.ts@2912:118-121` (PLATFORM_PILLARS "Transactional API & SMTP"); snippet tabs `App.tsx@2912:199-222` | Docs: is there an SMTP relay product? Capture SMTP docs page or its absence in nav/docs index | PARTIAL (see E-A3.1) |
| A3.2 | SMTP host `smtp.betteremail.app`, port 587, STARTTLS required | `data.ts@2912:41-42` | SMTP docs: host, port(s), TLS requirement verbatim | PARTIAL (see E-A3.2) |
| A3.3 | SMTP username is per-workspace; password shown once at creation | `data.ts@2912:43-44` (`<workspace_smtp_user>`, `<shown once when created>`) | SMTP credential UI/docs: username shape, show-once password, revoke flow | |

### A4. Sending domains and DNS authentication

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A4.1 | A domain has a region (`us-east-1` / `eu-west-1`) | `server/index.ts@2912:79-81`; rendered `App.tsx@2912:543-545` | Domains page: is a region shown/assigned per domain? Capture exact region labels | |
| A4.2 | Domain status is `verified` or `pending` | `server/index.ts@2912:79-81` (2 verified, 1 pending) | Domains page: full status vocabulary (pending/verified/failed?) and badge labels | |
| A4.3 | SPF, DKIM, DMARC each have an OK/not-OK state per domain | `server/index.ts@2912:79-81` (booleans); badges `App.tsx@2912:548-552` | Domain detail: which DNS checks are presented, exact record types/hosts/values, per-record status | |
| A4.4 | Guided SPF/DKIM/DMARC verification + automatic bounce/complaint suppression | `data.ts@2912:123-125` (PLATFORM_PILLARS "Deliverability & DNS health") | Domain onboarding flow: steps, DNS records issued, verify action; suppressions UI/docs | |
| A4.5 | DKIM signs every campaign and transactional message | `data.ts@2912:129` (GLOSSARY) | Docs: DKIM signing behaviour for API vs SMTP vs broadcasts | |
| A4.6 | SPF record authorizes the provider to send for the domain | `data.ts@2912:130` | Domain DNS instructions: exact SPF include value Resend issues | |
| A4.7 | DMARC protects against spoofing / improves trust | `data.ts@2912:131` | Domain DNS instructions: does Resend issue a DMARC record or only recommend one? Capture verbatim | |
| A4.8 | Verify a sending domain "in two minutes" (guided flow) | `data.ts@2912:79` (Welcome template body) | Domain add flow: step count/labels; any time claims on the page | |
| A4.9 | `GET /api/domains` returns the domain list | `server/index.ts@2912:143` | Domains API/docs: list endpoint + response fields (records? statuses?) | |
| A4.10 | Sender domain must be verified before sending (implicit: domains gate sending) | Pillars `data.ts@2912:123-125`; no enforcement code at 2912 (server accepts any `from`, `server/index.ts@2912:111`) | Docs: unverified-domain sending rules (e.g. test-mode/onboarding sender limits if any); capture verbatim | |

### A5. Delivery statuses, test mode, suppression

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A5.1 | Message status vocabulary: `delivered \| bounced \| complained \| queued` | `server/index.ts@2912:10`; `App.tsx@2912:25` | Emails page/detail: full status set and labels (sent? failed? opened?) | |
| A5.2 | Test-mode addresses simulate outcomes: `bounced@…` → bounced, `complained@…` → complained, anything else → delivered | `server/index.ts@2912:84-89`; UI chips `App.tsx@2912:265-280`; test `tests/server.test.ts@2912:12-29` | Docs: does Resend have test/sandbox addresses or a test mode? Capture names verbatim if present, else record absence | PARTIAL (see E-A5.2) |
| A5.3 | Bounce/complaint suppression: simulated outcomes preview "bounce suppression and complaint tracking" | `App.tsx@2912:260-263` | Docs/dashboard: suppression list behaviour, automatic suppression on hard bounce/complaint | |
| A5.4 | Delivery outcome is visible immediately in a live activity log | `App.tsx@2912:243-251`, log `:488-520` | Dashboard emails/log view: refresh behaviour, per-message status display | |

### A6. Webhooks, events, analytics

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A6.1 | Webhook event types: `email.sent`, `email.delivered`, `email.bounced`, `email.complained`, `email.opened` | `server/index.ts@2912:15-21` | Webhooks docs/page: full event-type list verbatim (incl. any `email.clicked`, delivery-delayed, failed) | |
| A6.2 | Webhook payload carries `id, type, emailId, to, timestamp` | `server/index.ts@2912:15-21`; seed events `:54-76` | Webhooks docs: sample payload capture — every field name verbatim | |
| A6.3 | Events fire in real time on send ("streams to your CRM or webhooks") | `App.tsx@2912:305-308`; created synchronously in `server/index.ts@2912:128-136` | Docs: delivery guarantees/timing language; webhook retry policy if published | PARTIAL (see E-A6.3) |
| A6.4 | Endpoint list read: `GET /api/webhooks` (latest 12) | `server/index.ts@2912:141`; client `App.tsx@2912:77-81` | Webhooks page/API: endpoint CRUD surface, event subscription UI, delivery log | |
| A6.5 | Analytics: deliverability rate, sent/delivered/bounced/complained counts | `server/index.ts@2912:145-156`; UI `App.tsx@2912:453-470` | Dashboard metrics/analytics page: metric names, definitions, date ranges | |
| A6.6 | Open rate and click rate are first-class metrics (64.2% / 18.7% mock values) | `server/index.ts@2912:156-157`; hero `App.tsx@2912:174-181` | Metrics page/docs: open/click tracking availability and labels; note any tracking-disabled caveats | |
| A6.7 | 7-day delivered/bounced series chart | `server/index.ts@2912:158-166`; bars `App.tsx@2912:471-485`; test asserts length 7 `tests/server.test.ts@2912:49` | Analytics page: chart series/dimensions presented | |
| A6.8 | Health endpoint: `GET /api/health` → `operational`, `uptime 99.99%`, `region us-east-1` | `server/index.ts@2912:95-102`; test `:5-10` | Status page (if any) + docs: published uptime/regions. Mock values themselves are not Resend claims — capture only Resend's own | |

### A7. Marketing extensions (prototype-only at 2912 — capture presence/absence)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A7.1 | Campaign broadcasts to an audience segment, A/B test on click rate (20% split), send-by-recipient-timezone scheduling | `data.ts@2912:2-11`; hero "Sent · 14,820 recipients" `App.tsx@2912:167` | Landing/pricing/nav: any broadcast/campaign product? Capture nav + pricing feature lists verbatim | |
| A7.2 | Visual automations: segment-join trigger, wait steps, conditional branch on open, tagging | `data.ts@2912:13-21`; pillar `:106-109`; hero badge `App.tsx@2912:193` | Nav/docs/pricing: automations/workflows product surface, or absence | |
| A7.3 | Audiences: dynamic segments, custom fields, tags, automatic double opt-in | `data.ts@2912:110-113`, `:132` | Nav/docs: contacts/audiences/segments surface, or absence | |
| A7.4 | Signup forms, pop-ups, hosted signup pages feeding segments | `data.ts@2912:114-117` | Nav/docs/pricing feature lists: forms/landing-pages surface, or absence | |
| A7.5 | Drag-and-drop newsletter builder with reusable blocks | `data.ts@2912:102-105` | Nav/docs: editor/builder product surface, or absence | |
| A7.6 | Template gallery: Newsletter (Campaign), Welcome Series (Automation), Order Receipt (Transactional) | `data.ts@2912:58-99`; rendered `App.tsx@2912:336-379` | Templates/docs: template library existence + categories; capture gallery labels | |
| A7.7 | Positioning: "simplicity of MailerLite and the all-in-one reach of Brevo"; "between MailerLite and Brevo" | `App.tsx@2912:150-153`; `README.md@2912:3` | Landing page positioning copy: who Resend compares itself to (capture hero verbatim) | |

### A8. Pricing, limits, UI surface at 2912 (mostly absent — capture the gaps)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A8.1 | "Start free" / "Start free" CTA (free tier exists) | `App.tsx@2912:136`, `:571-573` | Pricing page: free tier existence, limits, price points — capture every number verbatim | CONFIRMED (see E-A8.1) |
| A8.2 | No pricing numbers at 2912 (no $/mo, quotas, or plan names in prototype) | Full-tree grep @2912: only `$49.00` order total `data.ts@2912:91,97` | Pricing page capture fills this: plans, included emails, overage, per-plan limits | CONFIRMED (see E-A8.2) |
| A8.3 | No rate/size/recipient limits at 2912 | Prototype server imposes none (`server/index.ts@2912:106-139` validates only recipient syntax) | Docs/pricing: API rate limits, max recipients, attachment/size limits — capture all numbers | PARTIAL (see E-A8.3) |
| A8.4 | Dashboard nav: Campaigns & API, Automations, Templates, Platform, Analytics | `App.tsx@2912:127-133` | Landing/app nav: exact section names (marketing nav vs app sidebar — capture both if session allows) | REFUTED (see E-A8.4) |
| A8.5 | Footer status pill "All systems operational" | `App.tsx@2912:65`, `:585-588`; health `:83` | Status page link/labels in Resend footer/nav | CONFIRMED (see E-A8.5) |

### A9. Delta `6b46b50` → `2912644` (brief range)

| # | Change | Evidence | Capture implication |
|---|---|---|---|
| A9.1 | Rebrand Better SMTP → Better Email (host, env var, brand) | `data.ts@6b46:4,7,35` (`api.bettersmtp.local`, `BSMTP_API_KEY`) vs `data.ts@2912:25,28,41` | Brand itself is not a Resend claim; ignore beyond noting prototype instability |
| A9.2 | **Idempotency-Key header removed** from TS snippet, and the whole cURL snippet deleted | `data.ts@6b46:9,20-32` present; absent @2912 `data.ts:23-37` | At brief head the prototype does NOT claim idempotency. Still capture Resend docs for an idempotency header (gap check, see B-section where it returns @4e9a) |
| A9.3 | SDK snippets (HTTP/cURL/SMTP) replaced by workflow snippets (Campaign/Automation/Transactional/SMTP) | `data.ts@6b46:1-40` → `data.ts@2912:1-46` | A1/A3/A7 claims above reflect the new surface; A9.2 is the only lost transactional claim |
| A9.4 | React email components (`receipt.tsx`, `password-reset.tsx`) replaced by section templates (Newsletter/Welcome/Receipt) | `data.ts@6b46:51-60` vs `data.ts@2912:58-99` | A1.10/A7.6 capture only; no code-component claim survives at 2912 |
| A9.5 | Server/test changes in range are rebrand-only (hosts, addresses, titles) | Diff `6b46..2912` touches `server/index.ts`, `tests/server.test.ts` for strings | No A-matrix claim depends on 6b46 server behaviour |

### A10. Explicit non-claims at 2912 (negative space REA must still probe)

The 2912 prototype makes **no** claim about: `cc`/`bcc`/`replyTo`, attachments,
custom headers/tags, scheduled send (`scheduledAt`), batch sending, receiving/
webhook signing verification, API-key scopes or key UI, domain deletion, webhook
endpoint CRUD, pricing tiers, quotas, or rate limits. Absence in the prototype is
not evidence about Resend — capture each on resend.com docs/pricing/dashboard and
record `PRESENT-NOT-CLAIMED` vs `ABSENT` so B3's plan covers the real surface.
(Several of these become claims at `4e9a` — Matrix B.)

### A11. Baseline docs in the PR base (not PR-added, for context only)

`docs/DASHBOARD-REA-RESEND-PLAN.md@8c40481` (linked from base `README.md:19`)
already frames the target views as `emails, domains, api-keys, webhooks, metrics,
settings` (`:123`) and forbids copying Resend assets/copy (`:15`). B2 treats those
view names as planning assumptions to verify in capture (A7.4/A8.4/B7.1), not as
prototype claims.

## B. Addendum at live head `4e9ad52` (post-brief third commit)

Paths below are bettersmtp repo paths at `4e9a`. This commit replaces the 2912
demo server (`/api/*`) with a `local_sink` scaffold (`/v1/*`) and adds a real
dashboard. Claims here supersede Matrix A on conflict.

### B1. Locked contracts (`packages/shared/src/contracts.ts@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B1.1 | Recipient status has 9 values: `queued, submitted, deferred, delivered, permanently_failed, bounced, complained, suppressed, unknown` | `contracts.ts:6-8` | Emails detail: full lifecycle/status vocabulary + plain-language labels | |
| B1.2 | Domain status: `pending \| verified \| failed` | `contracts.ts:10` | Domains page status set (superset of A4.2) | |
| B1.3 | Per-message event timeline types: `email.queued, email.mta_accepted, email.delivered, email.deferred, email.bounced, email.complained, email.suppressed` | `contracts.ts:16-23` | Email detail timeline: event names shown; note prototype has no opened/clicked *timeline* events (see B1.10 inconsistency) | |
| B1.4 | Message record: `id, orgId, projectId, idempotencyKey?, from, to[], subject, status, mtaAccepted, remoteMxAccepted, mtaQueueId, nodeId, latencyMs, createdAt, events[]` | `contracts.ts:25-41` | API docs response schema + dashboard detail: which fields are exposed to customers (node/queue ids are operator-internal — likely REFUTED as customer fields) | |
| B1.5 | DNS record model: types `TXT\|CNAME\|MX`; purposes `ownership, dkim, spf, dmarc, bounce_return_path`; each with host/value/verified | `contracts.ts:43-50` | Domain detail DNS table: record types, purposes, hosts/values, verified flags — capture the whole table for a test domain | |
| B1.6 | Domain record: `domain, region, status, assignedNodeId, dnsRecords[], createdAt` | `contracts.ts:52-62` | Domains API/page fields; region default `us-east-1` is B3.1 | |
| B1.7 | API-key scopes: `full_access \| sending_only \| read_only`; summary shows prefix, last-used, revoked-at | `contracts.ts:64-76`, `:177-182` (default `sending_only`) | API Keys page: scope names/default, prefix display, last-used column, revoke behaviour | |
| B1.8 | SMTP credential summary: `label, username, host, port, tlsRequired: true, revokedAt` | `contracts.ts:78-89` | SMTP credentials UI/docs field set | |
| B1.9 | Webhook endpoint: `url, events[], signingSecretPrefix, enabled`; delivery: `httpStatus, attempt, replayed` | `contracts.ts:91-111` | Webhooks page: signing secret handling, enable/disable, delivery log fields, replay control | |
| B1.10 | Webhook-subscribable events: `email.delivered, email.bounced, email.complained, email.opened, email.clicked` (default: delivered only) — **inconsistent with B1.3 timeline set and with A6.1 (`email.sent`, no clicked)** | `contracts.ts:189-197` | Webhooks docs/page: authoritative event list. Capture must resolve which of the three prototype vocabularies (A6.1/B1.3/B1.10) matches Resend | |
| B1.11 | Suppression entry: `reason: hard_bounce \| complaint \| manual_policy`, `policyVersion` | `contracts.ts:113-120` | Suppressions UI/docs: reasons presented, policy versioning visible or internal | |
| B1.12 | Usage summary: `period (YYYY-MM), monthlyQuota, billableRecipients, delivered/bounced/complained/suppressed, dailySeries` | `contracts.ts:122-132` | Usage/billing page: period, quota, billable definition (per recipient vs per email) | |
| B1.13 | Tenancy: org + project + role (`owner, admin, member, read_only`) + platform-operator flag, resolved server-side; client-supplied org in body never trusted | `contracts.ts:150-155`; `apps/api/src/middleware/auth.ts:17-28` (headers `x-org-id/x-project-id/x-role/x-operator`, defaults `org_bwm/proj_default/owner`) | Dashboard org/project switcher + team roles page: role names, org/project model. Header-based auth is local-dev only — capture whether Resend API docs show any tenant headers (expected: none, Bearer key carries tenancy) | |

### B2. Email sending API (`apps/api/src/routes/emails.ts@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B2.1 | `POST /v1/emails` validation: `from` 3–300 chars; `to` single address or array of 1–50; email ≤254 chars with `@`+`.`; `subject` 1–998; `html`/`text` each ≤200,000 chars, at least one required | `contracts.ts:159-167` | API docs: field limits verbatim (recipient count, subject length, body size, required html/text rules) | |
| B2.2 | No `cc/bcc/replyTo/attachments/tags/headers/scheduledAt/template/variables/receiving` fields in send schema | `contracts.ts:161-167` (closed field list) | API docs send schema: capture every accepted field. Any field Resend accepts that is absent here = prototype gap to record | |
| B2.3 | Sender must be a verified domain for this project (or `*.bettersmtp.dev` in dev); unverified → HTTP 403 `Sender domain is not verified…` | `emails.ts:14-18,57-59` | Docs: sending-from-unverified behaviour and error shape/code | |
| B2.4 | `Idempotency-Key` header returns (scopes org:project:key, replays existing record with HTTP 200) | `emails.ts:61-67,99`; field `contracts.ts:29` | API docs: idempotency support, header name, replay status code, retention window if stated | |
| B2.5 | Suppressed recipient blocks send with `email.suppressed` event (status `suppressed`, `mtaAccepted=false`) | `emails.ts:69-83,90-92` | Docs/test send: suppressed-recipient error vs silent drop behaviour | |
| B2.6 | Test-mode local-parts: `bounced/complained/deferred@…` force those outcomes, else delivered | `emails.ts:20-28` | Test-mode capture as A5.2, plus check for a `deferred` simulation | PARTIAL (see E-B2.6) |
| B2.7 | Event sequence on accept: `email.queued → email.mta_accepted → email.delivered\|bounced\|complained` | `emails.ts:73-83` | Email detail timeline labels/order on resend.com | |
| B2.8 | `GET /v1/emails` filters: `?status=`, `?q=` (id/subject/recipients substring) | `emails.ts:30-38` | Emails API/docs + dashboard filters: filter params and search behaviour | |
| B2.9 | `GET /v1/emails/:id` returns record or 404 | `emails.ts:40-45` | Email retrieve docs/endpoint existence | |
| B2.10 | Invalid request → HTTP 400 `{error, details}` (zod flatten) | `emails.ts:50-53` | Docs error envelope format verbatim | |

### B3. Domains API (`apps/api/src/routes/domains.ts@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B3.1 | `POST /v1/domains {domain, region}`; domain lowercased, DNS-name regex; region defaults `us-east-1` | `contracts.ts:170-175`; `domains.ts:23-37` | Add-domain flow/API: required fields, region choice presented or not | |
| B3.2 | Duplicate domain in project → HTTP 409 with existing record | `domains.ts:28-29` | Add-domain duplicate behaviour/error | |
| B3.3 | New domain starts `pending` with 5 DNS records: ownership TXT `bsmtp-verify=<token>` @apex; DKIM CNAME `bsmtp._domainkey.<domain>`; SPF TXT `v=spf1 include:… -all` @apex (merge-don't-replace note); DMARC TXT `_dmarc.<domain>` `v=DMARC1; p=none`; bounce CNAME `bounce.<domain>` | `domains.ts:8-16`; seed variant `apps/api/src/store/memory.ts:71-77` | Domain detail: Resend's exact record set — types, hostnames, value patterns, SPF merge guidance, DMARC issuance (A4.7), return-path record existence | |
| B3.4 | `POST /v1/domains/:id/verify` flips all records to verified and status to `verified` (simulated locally) | `domains.ts:39-47` | Verify flow: manual button vs auto-check, per-record status updates, failure states | |
| B3.5 | Domain is bound to an assigned sending node (`assignedNodeId`) | `contracts.ts:59`; `domains.ts:32` | Operator-internal in prototype; capture only if domains page exposes region/node info to customers | |

### B4. Credentials API (`apps/api/src/routes/credentials.ts@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B4.1 | `POST /v1/api-keys {name, scope}` → secret `bsmtp_live_<20>` shown once (201 `{key, secret}`), stored hashed, prefix = first 19 chars | `credentials.ts:19-33` | API Keys create flow: secret format/prefix shown, show-once warning copy, scope picker (B1.7) | |
| B4.2 | `GET /v1/api-keys` lists summaries (no secrets); `DELETE /v1/api-keys/:id` revokes (sets `revokedAt`, record retained) | `credentials.ts:8-17,35-41` | Keys page: list columns, revoke vs delete semantics | |
| B4.3 | `POST /v1/smtp-credentials {label}` → username `bsmtp_<4>`, host `smtp.bettersmtp.local`, port 587, password shown once (201) | `credentials.ts:48-62` | SMTP credential create flow: label/username/password presentation, host/port (A3.2/A3.3) | |
| B4.4 | `GET/DELETE /v1/smtp-credentials` list/revoke symmetric to API keys | `credentials.ts:43-46,64-70` | SMTP credentials list/revoke UI | |

### B5. Webhooks API (`apps/api/src/routes/webhooks.ts@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B5.1 | `POST /v1/webhooks {url, events[]}`; signing secret `whsec_<16>` shown once, prefix stored | `webhooks.ts:37-53` | Webhook create flow: URL+events form, secret presentation/copy, signing scheme name in docs | |
| B5.2 | Private/loopback/link-local webhook URLs rejected (SSRF guard: localhost, RFC1918, 169.254/16, `.local`, non-http(s)) | `webhooks.ts:11-27,41-43` | Webhook docs/UI: URL restrictions stated? Capture any validation copy | |
| B5.3 | `GET /v1/webhooks` returns endpoints + last 50 deliveries | `webhooks.ts:29-35` | Webhooks page: endpoint list + delivery history surface | |
| B5.4 | `POST /v1/webhooks/:id/test` creates a test delivery (HTTP 200, attempt 1) | `webhooks.ts:60-71` | Webhooks page: "send test event" control existence/label | |
| B5.5 | `POST /v1/webhooks/:id/replay/:deliveryId` replays with attempt+1, `replayed=true`, never re-sends email | `webhooks.ts:73-85` | Delivery detail: replay/resend control existence and copy | |

### B6. Usage, suppressions, health, operator (`@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B6.1 | `GET /v1/usage`: `monthlyQuota = 100,000`, `billableRecipients = sum(to[])`, 7-day delivered/bounced series only | `apps/api/src/routes/usage.ts:23-33` | Pricing/usage page: quota numbers per plan, billable definition, series dimensions (compare A8.2 — prototype number is a placeholder, capture Resend's real ones) | |
| B6.2 | `GET /v1/suppressions` lists org suppressions | `usage.ts:35-38`; UI search `apps/dashboard/src/pages/UsagePage.tsx:14-22` | Suppression list UI/docs: fields, search, manual add/remove | |
| B6.3 | `GET /v1/health` → `operational, mode: local_sink, uptime 99.99%, region us-east-1`; `GET /v1/auth/me` → tenant + orgs + projects | `apps/api/src/routes/health.ts:6-16` | Status page + dashboard account/org switcher (B1.13); uptime figure only if Resend publishes one | |
| B6.4 | Operator surface: node fleet list + drain toggle (`ready ↔ draining`), gated by operator flag → 403 otherwise. **BetterSMTP-internal, not a Resend claim** | `apps/api/src/routes/operator.ts:7-20`; lifecycle `contracts.ts:12-14`; seeds `memory.ts:87-90` | None — record as out-of-scope unless resend.com exposes fleet/region status publicly | |
| B6.5 | Root `/` reports `{service: bettersmtp-api, mode: local_sink, health: /v1/health}`; unmatched → 404 `{error: Not found}` | `apps/api/src/index.ts:24-25` | Not a Resend claim — capture API base URL/docs root behaviour only if docs state one | |

### B7. Dashboard UI surface (`apps/dashboard/src@4e9a`)

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| B7.1 | App sidebar pages: Emails, Domains, API Keys, Webhooks, Usage & Suppressions (+ operator-only Fleet & Nodes) | `apps/dashboard/src/components/Shell.tsx:5-10,56-69` | Logged-in app sidebar: exact page names/order (this replaces A8.4 marketing nav) | |
| B7.2 | Org switcher + project switcher pinned in sidebar; per-page primary CTA (Send test email / Add domain / Create API key / Add endpoint) | `Shell.tsx:12-14,42-55,77-80` | App chrome: workspace switcher existence, CTA labels per page | |
| B7.3 | Usage page: KPI tiles (delivered/bounced/complained/suppressed), "Monthly quota · YYYY-MM" bar `billable / quota`, 7-day chart, suppression table with search | `UsagePage.tsx:22-42` | Usage/metrics page layout + labels (A6.5/A6.6/B6.1) | |
| B7.4 | Seed data shapes the demo: domains `bwm.example` (verified, us-east-1), `staging.bwm.example` (pending, eu-west-1); suppression `blocked@bettersmtp.dev` (hard_bounce) | `memory.ts:78-85` | Not Resend claims — ignore values, capture only equivalent Resend fields/states (B3.3/B1.11) | |

## C. Capture priority order for B3 (from this matrix)

1. **Pricing page** — resolves A8.1–A8.3, B6.1 (only place numbers exist; prototype has none at 2912 and a placeholder 100,000 at 4e9a).
2. **API docs: send email** — resolves A1.1–A1.10, B2.1–B2.10 (fields, limits, idempotency, errors).
3. **Webhooks docs/page** — resolves the three-way event-vocabulary conflict A6.1 vs B1.3 vs B1.10, plus B5.1–B5.5.
4. **Domains flow (needs session)** — A4.1–A4.10, B3.1–B3.5 (exact DNS records issued).
5. **API Keys + SMTP credentials (needs session)** — A2.3, A3.1–A3.3, B4.1–B4.4.
6. **Emails/metrics pages (needs session)** — A5.1, A6.5–A6.7, B1.1/B1.3/B2.8.
7. **Landing/nav absence checks** — A7.1–A7.7 (campaigns/automations/audiences/forms): record PRESENT/ABSENT with capture handles, do not infer.

## D. Blockers and handoff

- **B2 blockers: none.** GitHub (Composio + `gh`) read PR #1 at all three commits.
- **Capture prerequisites (B1/B3, not B2):** items C4–C6 need an authorized
  Resend dashboard session; C1–C3 and C7 are public. REA artifacts stay in
  `/tmp/rea-resend/` per base plan `docs/DASHBOARD-REA-RESEND-PLAN.md@8c40481:16`
  — nothing raw gets committed to either repo.
- **Known prototype defects B3 should not chase:** bucket of mock numbers
  (latency 90–180 ms, 128,420 sent, 99.6% delivered, quota 100,000) are demo
  constants, cited above only where Resend publishes its own figure; the
  B1.3/B1.10 event-set inconsistency is a prototype bug — capture resolves it.
- Return path: B3 ticks Verdict columns in its capture plan against these IDs
  (A1.1…B7.4). Head of Development merges on Proof's SHA sign-off; this branch
  freezes at push time.

## E. Verdict mapping addendum (B2 prep for B1 capture)

Added after Matrix B, per the mapping rule in B3's capture plan section 7
(`docs/study/resend-capture-plan.md` @ `builder-3/resend-capture-plan`
c53aff4): each claim gets `flow/page (section 3) | step_id | artifact(s)
(section 4) | expected observation | verdict`. This addendum invents no
verdicts: NOW-row Verdict cells below were filled by B2 on 2026-12-18 from
B1 canonical evidence (see section G); P1 and N/A cells stay blank. B3 ticks
both this table and the Matrix A/B Verdict columns against the same IDs.

How to read:

- **Flow/page** uses B3 section 3 flows: `P0-A` marketing/pricing, `P0-B`
  public docs, `P0-C` login wall, `P1` authenticated read-only. A trailing
  `*` marks a page B3 section 3 does not name (plan gap, see section F).
- **step_id**: only `home-ready`, `goto-pricing`, `pricing-ready` exist in
  B3's example scenario JSON. Every other step_id below is B2-planned and
  B1/B3 must adopt the exact strings before the first run, because rerun
  comparison aligns by identical step_id (B3 sections 3 and 7). P0-B
  destinations stay provisional: B3 requires confirming exact docs paths
  from P0-A link evidence rather than guessing.
- **Category**: `NOW` = answerable-now (public: P0-A/P0-B, or P0-C up to the
  login wall). `P1` = blocked-awaiting-P1-test-account (authenticated
  dashboard checks; verdict needs Pete's disposable test account or exported
  session per B3 section 3). `N/A` = N/A-prototype-extension (mock numbers,
  seed data, internal operator surface, or rebrand churn: not Resend claims,
  capture at most incidentally). Mixed rows take the category of the page
  where the claim's distinctive assertion is verified, and the residual
  sub-check is noted in Expected observation or section F.
- **Artifacts** shorthand (B3 section 4): `A` accessibility, `D` dom,
  `SS` screenshot, `NET` network events with bodies/headers, `URL` url
  artifact. Text claims rest primarily on `A+D`; `SS` is layout proof;
  `NET` is added only where endpoint/payload shape is itself the claim.
  B3 section 4 caveats apply to every verdict later drawn from these:
  `not_requested` means not looked, and capture `limitations` block
  equality claims.
- **P2** (offline JS bundle inventory) is assigned to no row below: bundle
  strings may corroborate endpoints, but verdicts rest on rendered
  docs/dashboard evidence from P0/P1 first.

### E-A1. Transactional HTTP API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A1.1 | P0-B docs/send | docs-send-ready* | A+D, NET | Docs name the send endpoint, method, and required from/to/subject/html fields with a verbatim request example, or a different field set | NOW | PARTIAL (p0a-run3/home-ready DOM snippets): published examples show POST https://api.resend.com/emails with from/to/subject/html; API Sending reference page not captured |
| A1.2 | P0-B docs/send | docs-send-ready* | A+D | Docs show the accepted `from` format, including whether a display name is supported | NOW | CONFIRMED (p0d-sending-run1/sending-ref-ready): `from` string, required; "To include a friendly name, pass the sender as Name <email@example.com>", example Acme <onboarding@example.dev>; Node snippet Acme <onboarding@resend.dev> |
| A1.3 | P0-B docs/send | docs-send-ready* | A+D | Docs state whether `to` is a single address or an array, and any max-recipients-per-send number | NOW | PARTIAL (p0a-run3/home-ready DOM snippets): TypeScript snippet sends to as an array, wget snippet as a string; max recipients not captured |
| A1.4 | P0-B docs/send | docs-send-ready* | A+D, NET | Docs example response shows the success status code and whether an `id` field (and what envelope) is returned | NOW | PARTIAL (p0a-run3/home-ready demo copy shows HTTP 200 with an id; p0b-run2/api-ready code table lists 200 and no 201): prototype 201/envelope not observed; Sends reference uncaptured |
| A1.5 | P0-B docs/errors* | docs-errors-ready* | A+D | Docs state the validation-error status and error envelope for an invalid recipient (a live 4xx probe needs a send go-ahead, see F) | NOW | PARTIAL (p0d-errors-run1/errors-ready): `validation_error` Status 400, "An error was found with one or more fields in the request", suggested action says the message contains field details; no invalid-recipient-specific entry and no JSON `error` envelope shown; live 4xx unprobed (G4) |
| A1.6 | P0-B docs/send | docs-send-ready* | A+D | Docs show `from` and `subject` as required fields with no server defaults stated, or the defaults if stated | NOW | REFUTED (p0d-sending-run1/sending-ref-ready): `from` and `subject` both string, required, no server defaults stated; template-send defaults are template-scoped only (payload `from`/`subject`/`reply_to` override template defaults, and must be provided if the template has none), not a general omitted-field default |
| A1.7 | P1 emails | p1-emails-ready | A+D+SS, NET | Emails list surface with pagination/filter params; any list endpoint in docs is a secondary sub-check | P1 | |
| A1.8 | P1 email detail* | p1-email-detail-ready | A+D+SS | Email detail field labels verbatim: which of id/from/to/subject/status/timestamps/(latency) are shown | P1 | |
| A1.9 | P0-A home/pricing | home-ready, pricing-ready | A+D | Only if Resend itself publishes latency or performance numbers; the prototype 90-180 ms mock is not a claim | N/A | |
| A1.10 | P0-B docs/send, docs/templates* | docs-send-ready*, docs-templates-ready* | A+D | Send schema either accepts template+variables fields or not; template feature surface captured separately if present | NOW | CONFIRMED (p0d-sending-run1/sending-ref-ready): `template` object accepted with `id` (id or alias of the published template) + `variables` object (key/value; key no more than 50 characters, string value maximum 2,000 characters); template excludes html/text/react else validation error; Resend shape is nested `template:{id,variables}`, not the prototype flat pair |

### E-A2. Auth and credentials

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A2.1 | P0-B docs/auth* | docs-auth-ready* | A+D | Auth section states the header verbatim (Authorization: Bearer\<key\> scheme or other); dashboard key format is a P1 residual | NOW | CONFIRMED (p0b-run2/api-ready): Authorization: Bearer header verbatim, key shown as re_xxxxxxxxx |
| A2.2 | P0-B docs/auth* | docs-auth-ready* | A+D | Docs snippets show env-var key guidance; how many keys a workspace holds is a P1 residual on the API keys page | NOW | PARTIAL (p0a-run3/home-ready DOM snippets use process.env.RESEND_API_KEY): env-var pattern in marketing snippets; docs guidance and key count uncaptured |
| A2.3 | P1 api-keys | p1-api-keys-ready, p1-api-key-create-ready | A+D+SS | API Keys page: create entry point, show-once warning copy (opening the form only under read-only P1), prefix display, revoke/delete controls | P1 | |
| A2.4 | P0-A home, P0-C login wall | home-ready, goto-login, login-wall-ready | A+D+SS, URL | Exact nav CTA labels on the landing page, then at the wall only: form fields, OAuth/SSO buttons, bot-check widgets, error text | NOW | PARTIAL (p0a-run3/home-ready nav Log in + Get started; pricing-ready CTA Sign up for free; p0c-run2/login-ready wall: Email textbox, Log In disabled, Google/GitHub buttons, /signup link): no literal Start free label on captured pages (run2 completed; run1 selector failure superseded) |

### E-A3. SMTP relay

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A3.1 | P0-B docs/SMTP* | docs-smtp-ready* | A+D | Docs index/nav either contains an SMTP relay product page or shows its absence | NOW | PARTIAL (p0a-run3/pricing-ready row SMTP relay; home-ready SMTP snippet tab): product present; dedicated SMTP docs page not captured, absent from captured docs navs |
| A3.2 | P0-B docs/SMTP* | docs-smtp-ready* | A+D | SMTP docs state host, port(s), and TLS requirement verbatim, or no such page exists | NOW | PARTIAL (p0a-run3/home-ready DOM SMTP snippets): smtp.resend.com port 587, username resend, use_tls True / MAIL_ENCRYPTION tls; P2 snippet extension (JS-INVENTORY-B1, p0a+p0c): 465 variant in a Nodemailer-style snippet alongside the 587+tls framework examples (host x12, 587 x4, 465 x6 near-port contexts); SMTP docs page uncaptured |
| A3.3 | P1 smtp-creds* | p1-smtp-creds-ready | A+D+SS | SMTP credential UI/docs: username shape, show-once password warning copy, revoke flow (value issuance needs a create go-ahead) | P1 | |

### E-A4. Sending domains and DNS

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A4.1 | P1 domains | p1-domains-ready | A+D+SS | Domains list/detail shows a region label per domain, or no region concept is presented | P1 | |
| A4.2 | P1 domains | p1-domains-ready | A+D, SS | Full domain status vocabulary and badge labels (pending/verified/failed or other set) | P1 | |
| A4.3 | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Domain detail presents per-check DNS states with exact record types, hosts, and values for SPF/DKIM/DMARC | P1 | |
| A4.4 | P1 domain add/detail* | p1-domain-add-ready, p1-domain-detail-ready | A+D+SS | Guided verification steps with records issued and a verify action; suppression sub-check sits on P1 suppressions (A5.3) | P1 | |
| A4.5 | P0-B docs/domains* | docs-domains-ready* | A+D | Docs state DKIM signing behaviour per surface (API vs SMTP vs broadcasts); per-domain detail is a P1 residual | NOW | PARTIAL (p0d-createdomain-run1/create-domain-ref-ready + p0d-domains-run1/add-domain-guide-ready + domains-ref-ready; p0d-sending-run1/sending-ref-ready): create-domain Response records include {record:"DKIM", name:"resend._domainkey", type:"TXT", value:"p=MIGf...", status:"not_started", ttl:"Auto"} plus SPF MX/TXT records, and DKIM/SPF configurations must match Resend-generated records exactly; no per-surface DKIM-signing statement for API vs SMTP vs broadcasts on any captured page (record text alone caps PARTIAL per K4) |
| A4.6 | P1 domain detail* | p1-domain-detail-ready | A+D | Domain DNS instructions give the exact SPF include value issued for a test domain | P1 | |
| A4.7 | P1 domain detail* | p1-domain-detail-ready | A+D | Instructions either issue a DMARC record to add or only recommend one; capture the verbatim guidance | P1 | |
| A4.8 | P1 domain add* | p1-domain-add-ready | A+D+SS | Add-domain flow step labels/counts and any time-to-verify claim copy (form opened only, no submit under read-only P1) | P1 | |
| A4.9 | P0-B docs/domains* | docs-domains-ready* | A+D, NET | Domains API reference shows a list endpoint and its response fields, if published; dashboard field set is a P1 residual | NOW | CONFIRMED (p0d-domains-run1/domains-ref-ready): GET /domains, "Retrieve a list of domains for the authenticated user", `limit` required 1-100 with `after`/`before` pagination; Response example `{object:list, has_more, data:[{id, name, status, created_at, region, open_tracking, click_tracking, capabilities{sending, receiving}}]}` (no DKIM/records fields on the list page) |
| A4.10 | P0-B docs/send, docs/domains* | docs-send-ready*, docs-domains-ready* | A+D | Docs state unverified-domain sending rules and any test/onboarding sender limits verbatim | NOW | CONFIRMED (p0d-domains-run1/add-domain-guide-ready; p0d-errors-run1/errors-ready; p0d-sending-run1/sending-ref-ready): "Before you can send or receive emails with Resend, you must have a verified domain"; 403 `validation_error` "The domain ... is not verified" with `from` matching a verified domain, plus testing limit "You can only send testing emails to your own email address ... verify a domain ... to send to other recipients"; onboarding sender named in the send snippet |

### E-A5. Statuses, test mode, suppression

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A5.1 | P1 emails, email detail* | p1-emails-ready, p1-email-detail-ready | A+D+SS | Full message status set and labels as displayed in list and detail (sent/delivered/bounced/complained/failed/opened or actual set) | P1 | |
| A5.2 | P0-B docs/send* | docs-send-ready* | A+D | Docs name any test/sandbox addresses or test mode verbatim, or state none; exercising them needs a send go-ahead (F) | NOW | PARTIAL (p0b-run2/send-ready): delivered@, bounced@, complained@ (marked as spam), suppressed@ at resend.dev simulate events, plus-labeling supported; no deferred address on the complete page; prototype domains differ |
| A5.3 | P1 suppressions*, docs | p1-suppressions-ready | A+D+SS | Suppression list behaviour and any automatic-suppression-on-bounce/complaint statements (docs sub-check in docs-send-ready*) | P1 | |
| A5.4 | P1 emails | p1-emails-ready | A+D+SS, NET | Emails/log view shows per-message status and its refresh behaviour observable read-only | P1 | |

### E-A6. Webhooks, events, analytics

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A6.1 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Webhooks docs list the full subscribable event-type set verbatim (incl. clicked/delayed/failed if present) | NOW | CONFIRMED (p0d-webhookpages-run1/event-types-settle): H1 `Event Types`, "List of supported event types and their payload."; Email Events list contains all five prototype types `email.sent`, `email.delivered`, `email.bounced`, `email.complained`, `email.opened`, plus extras `email.clicked`, `email.delivery_delayed`, `email.failed`, `email.received`, `email.scheduled`, `email.suppressed` (37 codes total across Email, Domain, Contact, Suppression, Topic and Inbox Events; extras recorded per K3) |
| A6.2 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Sample webhook payload captured with every field name verbatim | NOW | CONFIRMED (p0d-webhookpages-run1/create-webhook-settle): "The webhook will send a JSON payload to your endpoint with the event details. For example:"; sample top-level `type` ("email.bounced"), `created_at`, `data`; equivalents verbatim: type=`type`, timestamp=`created_at`, emailId/id=`data.email_id` (also `data.broadcast_id`, `data.message_id`, `data.template_id`), to=`data.to`; other `data` fields `from`, `subject`, `bounce{message, subType, type}`, `tags{category}`; no top-level `id`, `emailId` or `timestamp` name in the sample |
| A6.3 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D | Docs timing/delivery-guarantee and retry-policy language for events | NOW | PARTIAL (p0a-run3/home-ready webhooks section): real-time notifications for delivered/opened/bounces/clicks; retry and timing policy uncaptured |
| A6.4 | P1 webhooks* | p1-webhooks-ready | A+D+SS, NET | Webhooks page surface: endpoint list, event subscription UI, delivery log (any docs list endpoint is a secondary sub-check) | P1 | |
| A6.5 | P1 usage* | p1-usage-ready | A+D+SS | Metrics/analytics page: metric names, definitions, and date ranges presented | P1 | |
| A6.6 | P1 usage* | p1-usage-ready | A+D+SS | Open/click tracking availability, metric labels, and any tracking-disabled caveats | P1 | |
| A6.7 | P1 usage* | p1-usage-ready | A+D+SS | Chart series and dimensions presented on the analytics/usage page | P1 | |
| A6.8 | P0-A home (footer)* | home-ready | A+D | Only Resend's own published status/uptime/region labels if present; prototype 99.99% mock is not a claim (no status-page flow in B3, F) | N/A | |

### E-A7. Marketing extensions (presence/absence only)

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A7.1 | P0-A home, pricing | home-ready, pricing-ready | A+D+SS | Nav and pricing feature lists either show a broadcast/campaign product or record its absence; prototype extension either way | N/A | |
| A7.2 | P0-A home, pricing; P0-B docs index* | home-ready, pricing-ready, docs-home-ready* | A+D | Nav/docs/pricing either show an automations/workflows surface or record its absence | N/A | |
| A7.3 | P0-A home, pricing; P0-B docs index* | home-ready, pricing-ready, docs-home-ready* | A+D | Nav/docs either show contacts/audiences/segments surface or record its absence | N/A | |
| A7.4 | P0-A home, pricing; P0-B docs index* | home-ready, pricing-ready, docs-home-ready* | A+D | Feature lists either show signup forms/pop-ups/hosted pages or record their absence | N/A | |
| A7.5 | P0-B docs index* | docs-home-ready* | A+D | Docs/nav either show an editor/builder product surface or record its absence | N/A | |
| A7.6 | P0-B docs/templates*, P0-A pricing | docs-templates-ready*, pricing-ready | A+D+SS | Template library existence and category labels if present, or absence recorded; a P1-only gallery would be a residual | N/A | |
| A7.7 | P0-A home | home-ready | A+D+SS | Landing hero positioning copy verbatim; the prototype MailerLite/Brevo positioning is not itself a Resend claim | N/A | |

### E-A8. Pricing, limits, UI surface at 2912

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A8.1 | P0-A pricing | goto-pricing, pricing-ready | A+D+SS | Free tier existence with every price/limit number on the page captured verbatim | NOW | CONFIRMED (p0a-run3/pricing-ready): Free tier $0/mo, 3,000 emails/mo, 100/day; CTA label is Sign up for free / Get started |
| A8.2 | P0-A pricing | pricing-ready | A+D+SS | Plan names, included-email allowances, and overage pricing (fills the prototype's absent numbers) | NOW | CONFIRMED (p0a-run3/pricing-ready): Free $0 3,000/mo; Pro $20 50,000/mo; Scale $90 100,000/mo; Pro/Scale extra $0.90 per 1,000; Custom flexible |
| A8.3 | P0-B docs/send, docs/limits* | docs-send-ready*, docs-errors-ready* | A+D | Published API rate limits, max recipients, and attachment/size limits with all numbers verbatim | NOW | PARTIAL (p0b-run2/api-ready: default 10 requests/sec per team, 429 on exceed; p0a-run3/pricing-ready: plan quotas): max-recipients and body/attachment size limits uncaptured |
| A8.4 | P0-A home | home-ready | A+D+SS | Marketing nav section names verbatim; app sidebar names are the P1 residual answered under B7.1 | NOW | REFUTED (p0a-run3/home-ready banner): Features, Company, Enterprise, Help, Docs, AI, Pricing, Log in, Get started; prototype dashboard-nav labels absent (app sidebar is P1, see B7.1) |
| A8.5 | P0-A home (footer)* | home-ready | A+D | Footer status link/label if present; a dedicated status page has no B3 flow (F) | NOW | CONFIRMED (p0a-run3/home-ready footer): All systems operational and Status links to /status |

### E-A9. Delta 6b46b50 to 2912644

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A9.1 | — | — | — | Nothing to capture: prototype rebrand is not a Resend claim | N/A | |
| A9.2 | P0-B docs/send | docs-send-ready* | A+D | Docs state whether Resend supports an idempotency header (gap check despite its removal at 2912; replay behaviour needs a send go-ahead, F) | NOW | PARTIAL (p0b-run2/send-ready docs nav): Idempotency Keys guide listed at /docs/dashboard/emails/idempotency-keys; header/replay specifics uncaptured |
| A9.3 | — | — | — | Nothing to capture directly: snippet-surface churn, covered indirectly by A1/A3/A7 rows | N/A | |
| A9.4 | — | — | — | Nothing to capture directly: component-to-section template churn, covered by A1.10/A7.6 | N/A | |
| A9.5 | — | — | — | Nothing to capture: rebrand-only server/test string changes in range | N/A | |

### E-A10. Explicit non-claims at 2912 (negative-space probes)

Numbered here only so B1/B3 can tick them; these are probes, not prototype
claims, and are counted separately from the 102 claim rows in section F.
Record `PRESENT-NOT-CLAIMED` vs `ABSENT` (per section A10) once evidence lands.

| # | Probe | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|---|
| A10.1 | cc/bcc/replyTo fields | P0-B docs/send | docs-send-ready* | A+D | Send schema field list includes or omits cc, bcc, replyTo | NOW | PRESENT-NOT-CLAIMED (p0d-sending-run1/sending-ref-ready): schema includes `bcc`, `cc`, and `replyTo`, each string \| string[] with no required marker |
| A10.2 | attachments | P0-B docs/send | docs-send-ready* | A+D | Send schema/docs state attachment support and any size limit, or omit it | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Attachments guide): size limit uncaptured |
| A10.3 | custom headers/tags | P0-B docs/send | docs-send-ready* | A+D | Send schema includes or omits headers/tags fields | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Custom Headers and Tags guides): schema fields uncaptured |
| A10.4 | scheduled send (scheduledAt) | P0-B docs/send | docs-send-ready* | A+D | Send schema includes or omits a scheduling field | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Schedule Email guide; p0a-run3/pricing-ready row Schedule emails): P2 snippet extension (JS-INVENTORY-B1 chunk `01eyavqqa98g-.js`, p0a+p0c send snippet) supplies field names `scheduledAt` (TS x2) / `scheduled_at` (Python x5); schema verdict still needs the docs-send page |
| A10.5 | batch sending | P0-B docs/send, docs index* | docs-send-ready*, docs-home-ready* | A+D, NET | Docs/API reference shows a batch endpoint or product surface, or records its absence | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Batch Sending guide; p0a-run3/pricing-ready row Batch sending): endpoint uncaptured |
| A10.6 | receiving / inbound | P0-B docs index* | docs-home-ready* | A+D | Docs nav/index shows a receiving/inbound product or records its absence | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav Receiving section and Inboxes; p0a-run3/pricing-ready row Inbound emails) |
| A10.7 | webhook signing verification | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Webhooks docs describe payload signing and how receivers verify it, or omit it | NOW | PRESENT-NOT-CLAIMED (p0d-webhookpages-run1/verify-webhooks-settle, formerly p0a-run3/pricing-ready row Signed webhook endpoints): "Learn how to use the signing secret to verify your webhooks."; "Webhook signing secrets are used to validate the payload data sent to your application from Resend."; SDK `resend.webhooks.verify` with headers `id`/`svix-id`, `timestamp`/`svix-timestamp`, `signature`/`svix-signature` and `webhookSecret: process.env.RESEND_WEBHOOK_SECRET`; manual Svix `new Webhook(secret)` and `wh.verify(payload, headers)`; category stays PRESENT-NOT-CLAIMED (probe, not a prototype claim, per section E-A10) |
| A10.8 | API-key scopes / key UI | P1 api-keys, docs/auth* | p1-api-keys-ready, docs-auth-ready* | A+D+SS | Scopes/key UI visible in dashboard (P1); any scopes stated in docs are a NOW sub-check | P1 | |
| A10.9 | domain deletion | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Delete/remove control visible on domain detail if present (not exercised under read-only P1) | P1 | |
| A10.10 | webhook endpoint CRUD | P1 webhooks* | p1-webhooks-ready, p1-webhook-create-ready | A+D+SS | Create/edit/delete controls visible on webhooks pages (not exercised under read-only P1) | P1 | |
| A10.11 | pricing tiers | P0-A pricing | pricing-ready | A+D+SS | Every plan tier and price captured verbatim | NOW | PRESENT-NOT-CLAIMED (p0a-run3/pricing-ready): Free/Pro/Scale/Custom tiers with prices captured verbatim (see A8.2) |
| A10.12 | quotas | P0-A pricing; P1 usage residual* | pricing-ready, p1-usage-ready | A+D+SS | Quota numbers per plan on pricing; in-account quota display is the P1 residual (B6.1) | NOW | PRESENT-NOT-CLAIMED (p0a-run3/pricing-ready): 3,000/mo Free (100/day), 50,000 Pro, 100,000 Scale, $0.90 per 1,000 overage |
| A10.13 | rate limits | P0-B docs/limits*, pricing | docs-errors-ready*, pricing-ready | A+D | Published rate-limit numbers in docs/pricing, or their absence recorded | NOW | PRESENT-NOT-CLAIMED (p0b-run2/api-ready): default rate limit 10 requests/sec per team with 429; dedicated limits page uncaptured |

### E-B1. Locked contracts

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B1.1 | P1 email detail* | p1-email-detail-ready | A+D+SS | Email detail lifecycle/status vocabulary and plain-language labels, compared against the prototype 9-value set | P1 | |
| B1.2 | P1 domains | p1-domains-ready | A+D+SS | Domain status set shown (pending/verified/failed or actual set) | P1 | |
| B1.3 | P1 email detail* | p1-email-detail-ready | A+D+SS, NET | Per-message timeline event labels and order shown in detail view | P1 | |
| B1.4 | P1 email detail*; P0-B docs/send | p1-email-detail-ready, docs-send-ready* | A+D, NET | Customer-exposed message fields in detail/docs schema vs operator-internal fields (node/queue ids not customer fields) | P1 | |
| B1.5 | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Whole DNS table for a test domain: record types, purposes, hosts, values, verified flags | P1 | |
| B1.6 | P1 domains, domain detail* | p1-domains-ready, p1-domain-detail-ready | A+D+SS | Domain fields exposed in list/detail (region default assertion sits in B3.1) | P1 | |
| B1.7 | P1 api-keys | p1-api-keys-ready | A+D+SS | Scope names and default, prefix display, last-used column, revoked-state behaviour | P1 | |
| B1.8 | P1 smtp-creds* | p1-smtp-creds-ready | A+D+SS | SMTP credential summary field set as presented to customers | P1 | |
| B1.9 | P1 webhooks* | p1-webhooks-ready, p1-webhook-deliveries-ready* | A+D+SS | Signing-secret handling/prefix, enable-disable control, delivery log fields (status/attempt/replayed), replay control visibility | P1 | |
| B1.10 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Authoritative subscribable event list from docs, resolving the A6.1/B1.3/B1.10 three-way prototype conflict; dashboard subscription UI is the P1 residual | NOW | REFUTED (p0d-webhookpages-run1/event-types-settle + create-webhook-settle): create step 2 "Select all events you want to observe" and "View all possible event types and their webhook payload responses" link to the 37-code event-types list; that list contains `email.delivered`, `email.bounced`, `email.complained`, `email.opened`, `email.clicked` but also 32 further codes, so it does not equal the prototype five; no delivered-only default is stated on the event-types, create or verify mains (create `default` hits are `export default` code); per K3 the list contradicting equality triggers REFUTED |
| B1.11 | P1 suppressions* | p1-suppressions-ready | A+D+SS | Suppression reasons presented and whether any policy-version concept is customer-visible | P1 | |
| B1.12 | P1 usage* | p1-usage-ready | A+D+SS | Usage page: period label, quota display, billable-recipient definition (per recipient vs per email) | P1 | |
| B1.13 | P1 settings*; P0-B docs/auth* | p1-settings-ready, docs-auth-ready* | A+D+SS | Org/project/role names and switcher presence in dashboard; docs sub-check: no tenant headers in API auth docs (Bearer key carries tenancy) | P1 | |

### E-B2. Email sending API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B2.1 | P0-B docs/send | docs-send-ready* | A+D | Field-limit numbers verbatim (recipient count, subject length, body size, html/text required-ness) | NOW | PARTIAL (p0d-sending-run1/sending-ref-ready): `to` Max 50 matches the prototype 1-50; `from` length, `to` email format/length, `subject` length, and html/text size plus at-least-one rule are unstated on the reference page (html/text are each optional strings, omitted html auto-generates text; attachments max 40MB after Base64 is a separate field); no stated number contradicts |
| B2.2 | P0-B docs/send | docs-send-ready* | A+D | Complete accepted send-field list; any Resend field absent from the prototype closed list recorded as a gap | NOW | REFUTED (p0d-sending-run1/sending-ref-ready, G8-complete schema): accepted fields include prototype-absent `cc`, `bcc`, `replyTo`, `scheduledAt`, `headers`, `attachments`, `tags`, and `template`+`variables` (plus `react` and `topicId`); the closed prototype list is contradicted (`receiving` is not a send field) |
| B2.3 | P0-B docs/send | docs-send-ready* | A+D | Docs state unverified-sender behaviour and error code/shape (live 403 probe needs a send go-ahead, F) | NOW | PARTIAL (p0d-domains-run1/add-domain-guide-ready; p0d-errors-run1/errors-ready; sending-ref-ready silent): verified-domain requirement stated, plus 403 `validation_error` "domain is not verified" requiring `from` to match a verified domain and the testing-domain 403 (own address only); JSON error envelope shape unstated and live 403 unprobed (G4) |
| B2.4 | P0-B docs/send | docs-send-ready* | A+D | Docs state idempotency support: header name, replay status code, retention window if given | NOW | PARTIAL (p0d-sending-run1/idempotency-guide-ready primary, sending-ref-ready Headers residual): `Idempotency-Key` header, unique per request, maximum 256 characters, expires after 24 hours; same key within 24 hours returns the same response without resending, success returns the email ID, 400 invalid key and 409 different-payload/concurrent stated; org:project:key scope and a numeric replay status code are unstated, live replay unprobed (G4) |
| B2.5 | P0-B docs/send* | docs-send-ready* | A+D | Docs state suppressed-recipient behaviour (error vs silent drop); dashboard suppression surface is the P1 residual (B1.11/B6.2) | NOW | REFUTED (p0d-sending-run1/suppressions-guide-ready primary, sending-ref-ready silent): suppressed addresses are skipped when sending transactional/broadcast email (automation Send Email step shows skipped; log status `suppressed`; origins bounce/complaint/manual), i.e. silent drop per recipient rather than a send-blocking error; no `email.suppressed` event or `mtaAccepted` field on captured pages (`suppression.added`/`suppression.removed` are list-change notifications) |
| B2.6 | P0-B docs/send* | docs-send-ready* | A+D | Test-mode local-part names verbatim, including whether a deferred simulation exists (cf. A5.2) | NOW | PARTIAL (p0b-run2/send-ready): same test-address evidence as A5.2; no deferred simulation on captured page |
| B2.7 | P1 email detail* | p1-email-detail-ready | A+D+SS | Timeline label sequence on a sent message (queued, accepted, terminal outcome or actual labels/order) | P1 | |
| B2.8 | P1 emails*; P0-B docs/send | p1-emails-ready, docs-send-ready* | A+D+SS, NET | Filter/search behaviour in dashboard emails (status filter, id/subject/recipient search); docs list-endpoint params are a NOW sub-check | P1 | |
| B2.9 | P0-B docs/send | docs-send-ready* | A+D, NET | Retrieve-single-email endpoint existence and response shape in docs | NOW | PARTIAL (p0d-retrieve-run1/retrieve-email-ready): "Retrieve a single sent email.", `GET /emails/:email_id` (path param `id` string required, "The Email ID."), Node `resend.emails.get(...)`; Response example `{object:"email", id, message_id, to, from, created_at, subject, html, text, bcc, cc, reply_to, last_event, scheduled_at, tags[{name, value}]}`; no 404/error response is stated on the page (accessibility+DOM: 404/not_found 0 hits, G8-complete), and the errors-page `not_found` 404 ("The requested endpoint does not exist.") is endpoint-level, not an unknown-email-id shape, so the 404 half is unstated |
| B2.10 | P0-B docs/errors* | docs-errors-ready* | A+D | Error envelope format verbatim (error/details fields or actual shape) | NOW | PARTIAL (p0d-errors-run1/errors-ready): "Error schema" is classification-by-type only (type name, Status, Message, Suggested action per entry; `validation_error` 400, `missing_required_field` 422); no JSON envelope example and no `{error, details}`-equivalent fields are shown, so the prototype envelope is unverified rather than contradicted on wire shape |

### E-B3. Domains API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B3.1 | P1 domain add* | p1-domain-add-ready | A+D+SS | Add-domain form: required fields and whether a region choice (or default) is presented; form opened only under read-only P1 | P1 | |
| B3.2 | P1 domain add* | p1-domain-add-ready | A+D+SS | Duplicate-domain handling copy if visible pre-submit; the 409 behaviour itself needs a submit go-ahead (F) | P1 | |
| B3.3 | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Exact record set Resend issues for a new/test domain: types, hostnames, value patterns, SPF merge guidance, DMARC issuance, return-path record | P1 | |
| B3.4 | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Verify mechanism presented (manual button vs automatic check), per-record status updates, failure states; flipping state needs a write go-ahead | P1 | |
| B3.5 | P1 domains (incidental) | p1-domains-ready | A+D | Only if the domains page exposes region/node info to customers; assigned-node binding is prototype-internal | N/A | |

### E-B4. Credentials API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B4.1 | P1 api-key create* | p1-api-key-create-ready | A+D+SS | Create form: secret format/prefix presentation and show-once warning copy, scope picker (form opened only; issuance needs a create go-ahead, F) | P1 | |
| B4.2 | P1 api-keys | p1-api-keys-ready | A+D+SS | List columns (prefix, last-used, revoked state) and revoke-vs-delete semantics as presented; no revoke exercised read-only | P1 | |
| B4.3 | P1 smtp-creds* | p1-smtp-creds-ready, p1-smtp-cred-create-ready* | A+D+SS | SMTP credential create presentation: label field, username shape, host/port, show-once password copy (cf. A3.2/A3.3) | P1 | |
| B4.4 | P1 smtp-creds* | p1-smtp-creds-ready | A+D+SS | SMTP credential list/revoke UI symmetric to API keys, as presented | P1 | |

### E-B5. Webhooks API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B5.1 | P1 webhook create* | p1-webhook-create-ready | A+D+SS | Create form: URL and events fields, signing-secret presentation copy; signing scheme name is a docs sub-check (A10.7) | P1 | |
| B5.2 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D | Docs state any webhook URL restrictions/validation copy; form-level validation is a P1 residual on the create form | NOW | PARTIAL (p0d-webhooks-run1/webhooks-ready + p0d-webhookpages-run1/create-webhook-settle): introduction page silent (see L2); create page states only "Add your publicly accessible HTTPS URL" plus a dev-tunnel tip ("create a tunnel to your localhost server using a tool like ngrok", example `https://example123.ngrok.io/api/webhook`); SSRF, loopback, private-IP, RFC1918, 169.254, .local and non-http rejection copy absent from the event-types, create and verify mains (0 hits; `localhost` x1 is the tunnel tip only); per K3 silence is never REFUTED and caps at PARTIAL; form-level validation is a P1 residual on the create form |
| B5.3 | P1 webhooks* | p1-webhooks-ready, p1-webhook-deliveries-ready* | A+D+SS, NET | Endpoint list plus delivery-history surface (how many deliveries, which fields) | P1 | |
| B5.4 | P1 webhooks* | p1-webhooks-ready | A+D+SS | Send-test-event control existence and exact label; exercising it is a write action excluded by read-only P1 (F) | P1 | |
| B5.5 | P1 webhook deliveries* | p1-webhook-deliveries-ready* | A+D+SS | Replay/resend control existence and copy on delivery detail; exercising it is excluded by read-only P1 (F) | P1 | |

### E-B6. Usage, suppressions, health, operator

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B6.1 | P1 usage*; P0-A pricing sub-check | p1-usage-ready, pricing-ready | A+D+SS | Usage summary as presented in-account (quota, billable definition, series); quota numbers per plan are the NOW sub-check on pricing (cf. A8.2; prototype 100,000 is a placeholder) | P1 | |
| B6.2 | P1 suppressions* | p1-suppressions-ready | A+D+SS | Suppression list fields, search behaviour, and manual add/remove controls as presented | P1 | |
| B6.3 | — (status page has no B3 flow)* | — | — | Nothing direct: prototype health/auth-me mocks are not Resend claims; tenant half is answered under B1.13, status half under A6.8/A8.5 if a status page is ever captured | N/A | |
| B6.4 | — | — | — | Nothing to capture: fleet/drain operator surface is BetterSMTP-internal, explicitly not a Resend claim | N/A | |
| B6.5 | — | — | — | Nothing to capture: local-sink root/404 shape is not a Resend claim (API base behaviour only if docs state one, via B2.9) | N/A | |

### E-B7. Dashboard UI surface

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B7.1 | P1 app chrome* | p1-emails-ready | A+D+SS | Logged-in app sidebar: exact page names and order (the captured sidebar DOM on the first authenticated step answers this; replaces marketing-nav A8.4) | P1 | |
| B7.2 | P1 app chrome* | p1-emails-ready (switchers); per-page list steps (CTAs) | A+D+SS | Org/project switcher presence in chrome, and each list page primary CTA label (send test email / add domain / create API key / add endpoint or actual labels) | P1 | |
| B7.3 | P1 usage*, suppressions* | p1-usage-ready, p1-suppressions-ready | A+D+SS | Usage layout/labels: KPI tiles, quota bar, chart, suppression table with search (cf. A6.5-A6.7/B6.1) | P1 | |
| B7.4 | — | — | — | Nothing to capture: demo seed values are not claims; equivalent Resend fields/states are covered by B3.3/B1.11 | N/A | |

## F. Mapping summary and plan gaps for B3

### F1. Row counts by category

Claim rows are the 102 Matrix A/B rows. A10 probes (13) are counted
separately; they are negative-space checks, not prototype claims.

| Group | Rows | NOW (public) | P1 (blocked on test account) | N/A (prototype extension) |
|---|---|---|---|---|
| A1 | 10 | 7 | 2 | 1 |
| A2 | 4 | 3 | 1 | 0 |
| A3 | 3 | 2 | 1 | 0 |
| A4 | 10 | 3 | 7 | 0 |
| A5 | 4 | 1 | 3 | 0 |
| A6 | 8 | 3 | 4 | 1 |
| A7 | 7 | 0 | 0 | 7 |
| A8 | 5 | 5 | 0 | 0 |
| A9 | 5 | 1 | 0 | 4 |
| **Matrix A subtotal** | **56** | **25** | **18** | **13** |
| B1 | 13 | 1 | 12 | 0 |
| B2 | 10 | 8 | 2 | 0 |
| B3 | 5 | 0 | 4 | 1 |
| B4 | 4 | 0 | 4 | 0 |
| B5 | 5 | 1 | 4 | 0 |
| B6 | 5 | 0 | 2 | 3 |
| B7 | 4 | 0 | 3 | 1 |
| **Matrix B subtotal** | **46** | **10** | **31** | **5** |
| **Claim rows total** | **102** | **35** | **49** | **18** |
| A10 probes (separate) | 13 | 10 | 3 | 0 |
| **All mapped rows** | **115** | **45** | **52** | **18** |

### F2. Claims B3's plan cannot answer as written (gaps for B3 to fix)

- **G1. step_ids exist only for P0-A.** B3 section 3's example JSON names
  `home-ready`, `goto-pricing`, `pricing-ready`; every other step_id in
  section E is B2-planned. B1/B3 must adopt the exact strings before run 1
  (identical step_ids are required for rerun comparison, B3 sections 3/7).
  P0-B destinations additionally stay provisional until P0-A link evidence
  confirms exact docs paths, per B3's own do-not-guess rule.
- **G2. P0-B page list is thinner than the matrix.** B3 names docs home,
  a getting-started/send-email page, and an API-keys-or-domains reference
  page. No step exists yet for: webhooks docs (A6.1-A6.3, B1.10, B5.2,
  A10.7), SMTP docs (A3.1, A3.2), errors/limits reference (A1.5, A8.3,
  B2.10, A10.13), templates docs (A1.10, A7.6), a standalone auth section
  (A2.1, A2.2; may live on the send page, unknown until recon), or a
  domains reference beyond the dashboard (A4.5, A4.9, A4.10). Rows marked
  `*` in section E need B3 to extend P0-B from docs-home link evidence.
- **G3. P1 page list is thinner than the matrix.** B3's P1 names emails
  list, domains list, API keys list, and account/settings. Not named:
  email detail/timeline (A1.8, A5.1, B1.1, B1.3, B1.4, B2.7), domain
  detail and add-domain flow (A4.3, A4.4, A4.6-A4.8, B1.5, B1.6, B3.1-B3.4,
  A10.9), API-key create form (A2.3, B1.7, B4.1), SMTP credentials page
  and create form (A3.3, B1.8, B4.3, B4.4), webhooks pages including create
  and deliveries (A6.4, B1.9, B5.1, B5.3-B5.5, A10.10), usage/metrics page
  (A6.5-A6.7, B1.12, B6.1, B7.3), suppressions page (A5.3, B1.11, B6.2), and
  team/roles detail in settings (B1.13). Sidebar/switcher chrome (B7.1,
  B7.2) rides on every P1 step's DOM; B3 should state that explicitly.
- **G4. Read-only P1 cannot exercise write behaviour.** B3's P1 forbids
  send/create/delete/rotate without Pete's go-ahead in that turn, so even
  with a test account the following can only be observed as controls/copy,
  not behaviour: show-once secret values (A2.3, A3.3, B4.1, B4.3, B5.1),
  revoke/delete (A10.8-A10.10, B4.2, B4.4), domain-add submit, duplicate
  409, and verify flip (A4.8, B3.2, B3.4), webhook test and replay
  (B5.4, B5.5), and real sends including invalid-recipient, unverified
  sender, suppressed recipient, test-mode addresses, and idempotent
  replay probes (A1.5, A5.2, B2.3-B2.6). B3.3's exact issued record set is
  answerable from an existing test domain's detail page; records issued
  only at creation may need the submit in G4. Behavioural verdicts on
  these rows need a separate Pete approval beyond providing the account,
  and may otherwise land as PARTIAL (docs/UI copy only).
- **G5. Origin and deep-link unknowns.** Per B3 section 6, `request` steps
  and storage seeds bind to the `start_url` origin. If the app origin
  differs from the marketing/docs origin, P1 may need separate scenario
  files per origin (B3 already derives the P1 start URL from P0-C's final
  URL). Detail steps in section E (email/domain/webhook delivery) assume
  run-1 list pages expose clickable rows; selectors and destinations come
  from that recon, step_ids should not.
- **G6. Login ceiling.** P0-C answers A2.4 only up to the wall. If P1 login
  hits email verification, captcha/2FA, or SSO (B3 section 6), all 49 P1
  claim rows plus 3 P1 probes stay blocked. The P0 bot-check fallback
  (connect mode against a manually verified browser) may also change what
  run 1 produces; freeze the step_id list after recon and before the
  evidence run used for verdicts.
- **G7. No status page flow.** A6.8/B6.3 are N/A regardless, and A8.5's
  footer label is reachable from `home-ready`. Capturing a dedicated
  status page (possibly a separate origin needing its own scenario) is
  optional; B3 should either add it or record it as out of scope.
- **G8. Absence verdicts need schema completeness.** ABSENT/REFUTED calls
  on field-absence rows (A1.10, B2.2, A10.1-A10.5) are only as strong as
  the captured docs schema: large pages need the paged text inspection in
  B3 section 5 plus the completeness/`limitations` check in section 4
  before ticking. A truncated capture cannot support an absence verdict.

- **G1 update (2026-12-18).** B1 executed with step_ids `scenario_start`,
  `docs-ready`, `goto-send`, `send-ready`, `goto-api`, `api-ready`,
  `api-settle` (P0-B) and `login-settle`, `login-ready` (P0-C), not the
  E-planned `docs-*-ready*` strings. P0-A ids match (`home-ready`,
  `goto-pricing`, `pricing-ready`). B3 should adopt B1's executed strings in
  the plan before any rerun (comparison aligns by identical step_id).
- **G2 update (2026-12-18).** Executed P0-B pages were the KB introduction,
  send-test-emails, and API-reference introduction. Their captured navs name
  exact next destinations: Errors (`/docs/api-reference/errors`), Usage
  Limits (`/docs/api-reference/rate-limit`), guides under
  `/docs/dashboard/emails/` (batch-sending, attachments, schedule-email,
  custom-headers, idempotency-keys, email-suppressions, tags),
  `/docs/webhooks/introduction`, `/docs/create-an-api-key`,
  `/docs/add-a-domain`. API Sending/Domains/Webhooks subpages sit behind
  collapsed nav buttons (URLs not in captured text) and need a B3 recon step.
  No SMTP link appeared in any captured nav; an SMTP docs page may not exist.
- **G6 update (2026-12-18).** P0-C run2 completed all steps (waits on role
  textbox `Email`). Wall: H1 `Log in to Resend`, Email textbox, `Log In`
  disabled, Google/GitHub buttons, `/signup` link. B1 analysis counted
  `captcha` x4 (turnstile 0); treat as unresolved, B1/B3 to confirm. P1
  remains blocked on Pete's test account (49 claim rows + 3 probes).
- **G8 update (2026-12-18).** Canonical runs have per-step completeness
  `complete` with dropped=0, so page-text absence on captured pages is
  supportable within page scope (used for the `Start free` label and the
  missing `deferred` test address). The scenario-level events section is
  `incomplete` on all canonical runs, and the blank field-absence rows below
  stayed blank because their target pages were not captured at all.
- **G9 (new).** Executed P0-B destinations diverged from section E
  assumptions (no API Sending schema page was captured), leaving 18 of 35
  NOW claim rows blank (section G lists them). B3 to extend P0-B using the
  nav-confirmed URLs in the G2 update.
- **G10 (new).** Resend test addresses live at `@resend.dev`; the prototype
  uses its own domains. A5.2/B2.6 verdicts are mechanism-level PARTIAL;
  exact-address and field-schema claims need the API Sending docs.

What the plan can answer once G1-G3 page/step extensions are adopted: all
35 NOW claim rows and 10 NOW probes from public pages, and the 49 P1 claim
rows plus 3 P1 probes once Pete provides the test account (subject to G4
approvals for behavioural verdicts). The 18 N/A rows need no capture.



## G. Verdict fill log (B2, 2026-12-18, from B1 canonical evidence)

Evidence handles (canonical runs only; B1 run log `/tmp/rea-evidence/RUN-LOG-B1.txt`):

- P0-A: `p0a-run3-evidence.json` sha256
  `4206d63176994477ee9fdb70bd80197f89ce0a73158b6ef32a4ef608082022fa`, steps
  `scenario_start`/`home-ready`/`goto-pricing`/`pricing-ready`/`pricing-settle`.
- P0-B: `p0b-run2-evidence.json` sha256
  `f925d7c8ad1047cac9d69023261903d72aab015b5010535f1965c95f2484e47a`, steps
  `scenario_start`/`docs-ready`/`goto-send`/`send-ready`/`goto-api`/`api-ready`/`api-settle`.
- P0-C: `p0c-run2-evidence.json` sha256
  `9f8cfcc94c8b450967890709d0262a61a54848559f65087ed4d99d42fb8f4cfe`, steps
  `scenario_start`/`login-settle`/`login-ready`, all completed. Run1
  (`p0c-run1`) failed at `login-ready` (css `form` strict-mode, 3 forms);
  run2 waits on role textbox `Email` and completed, so A2.4 is graded from
  run2 rather than PARTIAL-at-wall.

Completeness (all canonical runs): every step `status=completed`,
`completeness=complete`, dropped=0, omissions empty. Scenario-level
completeness is `incomplete` with `missing=[events]` and
`equality_eligible=false`; inspect notes some selected network content was
unavailable. Verdicts below rest on per-step page captures (accessibility +
DOM), not on event-level claims.

Fill counts. NOW claim rows (35): CONFIRMED 4 (A2.1, A8.1, A8.2, A8.5),
REFUTED 1 (A8.4), PARTIAL 12 (A1.1, A1.3, A1.4, A2.2, A2.4, A3.1, A3.2, A5.2,
A6.3, A8.3, A9.2, B2.6), still blank 18 (below). NOW probes (10):
PRESENT-NOT-CLAIMED 9 (A10.2-A10.7, A10.11-A10.13), still blank 1 (A10.1).
P1 rows (49 claims + 3 probes) and N/A rows (18) are unchanged and blank.

Still blank for insufficient evidence (target pages not captured; no verdict
invented):

- API Sending reference/schema (fields, limits, template fields, retrieve,
  unverified/suppressed send behaviour, send-response specifics): A1.2,
  A1.4 (send half), A1.6, A1.10, B2.1, B2.2, B2.3, B2.4, B2.5, B2.9, A10.1.
- Errors page (`/docs/api-reference/errors`, linked from api-intro, not
  captured): A1.5, B2.10 (envelope shape; generic code table only).
- Webhooks docs (`/docs/webhooks/introduction`, linked from home and
  send-test pages, not captured): A6.1, A6.2, B1.10, B5.2, A10.7 (method).
  Home/pricing prose mentions delivered/opened/bounces/clicks and `All
  events` but no `email.*` event strings or payload were captured.
- Domains reference/docs (not captured): A4.5, A4.9, A4.10.
- SMTP docs page (existence unknown; no link in captured navs): A3.1/A3.2
  docs half (graded PARTIAL from pricing row + home snippets).

Incidental observations for B3 (N/A rows intentionally not graded here):
A7 presence is now visible in captured surfaces: pricing rows and FAQs
(Broadcasts, Automations add-on at $0.0015/run, Inboxes, inbound), home
footer feature links (`/features/automations`, `/features/audiences`,
`/features/broadcasts`, `/features/inbound`, `/features/templates`,
`/features/webhooks`), docs nav sections (Broadcasts, Contacts, Automations,
Templates, Receiving/Inboxes), API nav (Templates, Broadcasts, Automations,
Contacts/Segments/Suppressions). Limits: the pricing `Marketing emails` tab
was not selected in capture, and per-plan checkmark cells render as icons in
accessibility text (row presence yes, per-plan marks need DOM/screenshot).

### Verdict close-out addendum: P2 JS inventory (B2, 2026-12-18, claim #1743)

P2 cross-check only: no new capture, no credentials, B1 evidence files read
only and untouched. Handles: `JS-INVENTORY-B1.md` (15778 B, 131 lines,
sha256 `1f3d55dd2a5d50fcbb9874c2a270fe01f504f24dfb48c0494fe097b3d085dbbd`),
`EVIDENCE-INDEX-B1.md` post-P2 addendum (15634 B, sha256
`90be2e5e8ca9bcd91bdfd93e651bb2396b3ba74ccee4e57049797d92e9b1ed7c`), and the
P2 section of `RUN-LOG-B1.txt` (Builder 1, claim #1741). B1 headline,
verified against the inventory candidate table: zero candidates contradict
any filled NOW verdict at `a27acd72f0`. Per the section E P2 rule, verdicts
remain docs-primary; the P2 corroborations below support already-graded
cells and change none of them: the `POST /emails` send snippet with Bearer
auth and array `to` (A1.1, A1.3, A1.4, A2.1, A2.2), the `RESEND_API_KEY`
env name (A2.2), `delivered@resend.dev` and the onboarding sender (A5.2),
the `/status` route string (A8.5), pricing dollar tiers (A8.1, A8.2), the
Features submenu hrefs (A8.4), and login hCaptcha strings (A2.4). Internal
app strings, Mintlify-platform strings, and third-party host strings
(Stripe, PostHog, Reo) stay excluded per the inventory.

The two snippet-level extensions directed for this close-out are the only
verdict cells changed, and neither changes a count: A3.2 stays PARTIAL (465
snippet alongside 587+tls; dedicated SMTP docs page still uncaptured, and a
future SMTP capture must ask about both ports), and A10.4 stays
PRESENT-NOT-CLAIMED (`scheduledAt` / `scheduled_at` field names supplied at
snippet level; schema verdict still needs the docs-send page).

The 18 blank NOW claim rows stay blank, now terminally for P0+P2 evidence:
P2 holds no rendered page for their targets, and absence in JS strings
never proves absence on a rendered page (inventory limitations; G8). Each
row maps to its section I P0-D file, so no blank row is unspecified:

- `p0d-sending.json` (Sending reference RECON-FROZEN, plus idempotency and
  suppressions guides): A1.2, A1.6, A1.10, B2.1, B2.2, B2.3, B2.4, B2.5, B2.9,
  and probe A10.1. P2 insufficiency: field absence in the single marketing
  send snippet (`cc`/`bcc`/`replyTo`/`tags`/`headers`/`variables` x0 in that
  chunk) is snippet-only and is not schema proof, per the inventory. The
  A1.4 send half also rides this file; A1.4 itself stays PARTIAL (the P2
  snippet carries no 200/201 status string).
- `p0d-errors.json` (Errors and rate-limit pages, nav-confirmed): A1.5,
  B2.10. P2 insufficiency: no candidate; the p0b docs bundles are the
  Mintlify platform with 0 `api.resend.com` strings.
- `p0d-webhooks.json` (Webhooks introduction, nav-confirmed): A6.1, A6.2,
  B1.10, B5.2. P2 insufficiency: 0 hits for real webhook event names in all
  flows; `WEBHOOK_*` env names are config keys, not event types or payloads.
- `p0d-domains.json` (Domains reference RECON-FROZEN, plus add-domain
  guide): A4.5, A4.9, A4.10. P2 insufficiency: DKIM/SPF/DMARC marketing copy
  corroborates the concepts only, with no per-surface signing behaviour or
  domains-API fields; `onboarding@resend.dev` in snippets states no
  unverified-domain rule or limit.

Counts after close-out, unchanged: NOW claim rows (35) CONFIRMED 4
(A2.1, A8.1, A8.2, A8.5), REFUTED 1 (A8.4), PARTIAL 12, blank 18. NOW probes
(10) PRESENT-NOT-CLAIMED 9, blank 1 (A10.1). P1 rows (49 claims + 3 probes)
and N/A rows (18) stay blank, untouched. G9 stays open until B1 runs the
section I P0-D files and B2 grades that evidence; the only new capture
question from P2 is the A3.2 both-ports question above. No other B3 plan
gap is opened or closed by this addendum.

## H. P1 scenario specs (B2, 2026-12-18, claim #1742; doc-only prep)

Spec-only slice: no capture was run, no credentials were used, and no verdict
cell changed (P1 rows stay blank). B3 adopts these specs into
`docs/study/resend-capture-plan.md` (not edited here); B1 runs them. Live
scenario files holding secret references stay outside git (B3 section 3);
this section carries env-var names and shapes only, never values. Evidence
stays outside the repo (B3 section 4).

Grounding: B1 canonical evidence via `EVIDENCE-INDEX-B1.md` and
`RUN-LOG-B1.txt` (`/tmp/rea-evidence/`), B3 plan sections 2/3/6/7, and REA
source shapes verified in-tree (`src/domain/browserScenarioValues.ts:395-443`
request steps, `:449-494` storage/secrets; `browserScenario.test.ts:202-216`
cookie-seed example). Every URL below is either captured, nav-confirmed in
canonical evidence, or marked `RECON-FROZEN` (destination copied from recon
evidence before any verdict run). Nothing is guessed from prototype paths:
prototype routes such as `/v1/emails` are claims under test, never Resend
destinations.

### H1. Origins: what is confirmed, what recon must decide

- **Origin R = `https://resend.com` (confirmed).** Marketing (`/`,
  `/pricing`), docs (`/docs/...`), and the login wall are all on this origin
  in canonical evidence. P0-C final URL is `https://resend.com/login`
  (GET 200, no redirect chain observed, `EVIDENCE-INDEX-B1`), reached from
  the exact `/login` href in P0-A evidence. Section I (P0-D) rides Origin R.
- **Origin D = post-login dashboard origin (unknown).** No canonical run
  passed the wall, so no landing URL, app host, or dashboard path is known.
  Per B3 section 6 / G5, `request` steps and storage seeds bind to the
  `start_url` origin, and cross-origin flows need separate scenario files.
  The P1 specs below therefore carry one app page-group per file with
  `start_url` = `<APP_LANDING_URL>` frozen by recon: if the landing stays
  on Origin R, Origin D **is** R (one origin, cookies seeded for R); if
  login redirects to a new host, that host is Origin D and each file's
  `start_url`, cookie `destination`, and GET paths bind to D. Spec counts
  are reported per page-group (49 claim rows + 3 probes, all app-group);
  the R-vs-D split is a recon outcome, not a B2 guess.
- **App page paths are likewise unknown.** Destinations below are written as
  `goto-*` steps whose URL is frozen from recon nav/sidebar hrefs (exact
  strings recorded in the freeze note, H3). B3's P1 order (emails, domains,
  API keys, settings) is the starting order; B7.1's sidebar capture in recon
  confirms the real page names/order before freezing.

### H2. Auth variants (pick one per run; Pete gates in H6)

All variants share the canonical capture config (H7) and differ only in the
auth prefix. Secret values are never written anywhere in this file.

**C1 — Exported session cookie (B1-recommended first attempt).** Pete logs
in manually in his own browser, exports the session cookie, and records the
final landing URL. The scenario seeds it via declared secret reference
(no literal value in the file):

```json
"secrets": [
  { "secret_id": "resend_session_cookie",
    "environment_variable": "RESEND_SESSION_COOKIE" }
],
"storage": { "cookies": [{
  "name": "<COOKIE_NAME_FROM_EXPORT>",
  "value": { "source": "secret", "secret_id": "resend_session_cookie" },
  "destination": { "url": "<APP_LANDING_URL>" },
  "http_only": true, "secure": true, "same_site": "Lax"
}] }
```

Field shape per `browserScenarioValues.ts:449-494` (cookie entries require
`name`, `value`, `destination`, `http_only`, `secure`, `same_site`). The
cookie name, flags, destination URL, and even the env-var name above are
recon/Pete-confirmed placeholders (B2 draft), not observed facts. This exact
shape validated on 2026-12-18 (`validate-browser-scenario`, env unset):
`{"valid":true,"actions":1,"secrets":1}`. No fill or submit steps exist in
C1; session proof is the authenticated landing wait + authed nav (H4).

**C2 — Staged email/password via declared secrets.** Env names are the ones
B3 section 3 and the B1 index already name, `RESEND_TEST_EMAIL` /
`RESEND_TEST_PASSWORD` (secret_ids below are B2 draft strings):

```json
"secrets": [
  { "secret_id": "resend_test_email",
    "environment_variable": "RESEND_TEST_EMAIL" },
  { "secret_id": "resend_test_password",
    "environment_variable": "RESEND_TEST_PASSWORD" }
]
```

Draft prefix steps (locators from P0-C wall evidence; password step is
staged, so its locator is recon-only): `p1-login-settle`
(`wait_for_timeout` 4000 ms, mirroring canonical `login-settle`),
`p1-fill-email` (`fill` role `textbox` name `Email`, exact name from P0-C,
value secret `resend_test_email`), `p1-password-ready` (`wait_for` password
field visible; locator `RECON-FROZEN` — the wall DOM carries the password
input hidden and absent from the accessibility tree, so no exact name is
claimed here), `p1-fill-password` (`fill`, locator frozen in recon, value
secret `resend_test_password`), `p1-submit-login` (`click` role `button`
name `Log In`, the wall's disabled-until-email button). This prefix shape
validated schema-only on 2026-12-18: `{"valid":true,"actions":4,"secrets":2}`
(actions counted there as settle/fill/fill/click; the extra `wait_for` is
added by recon and re-validated then). Validation proves shape, not that
the Password locator or submit succeeds: the invisible hCaptcha may
challenge at submit (G6, H6 Gate 1). `start_url` for C2 is the confirmed
`https://resend.com/login`.

**C3 — Google/GitHub SSO (manual only).** Both buttons exist at the wall
(P0-C), but popup OAuth is not automatable here (B3 section 6). Spec: Pete
drives a headed browser manually (connect/passive recon per B3 section 1),
then exports a session cookie and continues as C1. No automated SSO fill
steps are spec'd; do not retry harder against a challenge (B3 section 6).

### H3. Step-id freeze draft and the G6 freeze rule

Step_ids below are a **frozen draft**: reserved now so B3 can adopt them
verbatim, but not frozen for verdicts until recon completes. Mechanics
(G6 + B3 sections 3/7): (1) a non-verdict recon run harvests the landing
URL/origin, sidebar names and hrefs, per-page ready locators, row-click
selectors, detail destinations, and network GET paths; (2) B3 records the
adopted strings (any change from this draft is written down with its
evidence); B1's already-executed strings win wherever a step reuses one
(P0-A `home-ready`/`goto-pricing`/`pricing-ready`; P0-C `login-settle`/
`login-ready` — P1 reuses the settled pattern under `p1-` names so rerun
comparison never conflates flows); (3) the verdict evidence run uses the
frozen list unchanged, with identical `step_id`s and identical capture
selections across reruns (different selections compare as unknown, B3
section 7). Locator vocabulary follows canonical lessons: `role=heading`
does not validate (use `css h1` where recon confirms an `h1`, else the
exact role name copied from recon accessibility text — role names must be
the element's exact full accessible name), and no page is assumed to have
a `main` landmark (home/pricing had none; login had one).

Ready-locator draft per page: `wait_for` `css h1` visible (timeout
20000 ms, canonical pattern) followed by a 1500 ms settle step
(`*-settle`, canonical `pricing-settle`/`api-settle` pattern). Recon
replaces the locator per page if `h1` is absent or ambiguous there; goto
steps use `wait_until: load`, timeout 30000 ms (canonical values). Create
forms are **opened only** under read-only P1 (visit the form page, capture,
leave without submitting; Gate 2 covers any submit).

Detail access draft (G5): list steps first; detail steps click the row
(`p1-open-email-detail`, `p1-open-domain-detail`,
`p1-open-webhook-deliveries`; click locators `RECON-FROZEN` from recon
accessibility/DOM) then wait at the E-planned `p1-*-detail-ready` step.
Step_ids do not change when selectors are frozen; if a list is empty in
the test account, the click cannot be frozen and its rows stay blocked
(H6 Gate 0 seeding decision) — an empty-list capture is still verdict
evidence for the list half of those rows.

### H4. Scenario files by page-group (one file per group, shared auth prefix)

Common file header (every file below, values from canonical B1 scenarios,
reconfirmed at recon): `browser.mode=launch`,
`browser.executable_path=/usr/bin/google-chrome` (B1 host value),
`command_timeout_ms=30000`, capture config per H7. C2 files additionally
carry the H2-C2 prefix verbatim (`p1-login-settle` … `p1-submit-login`,
Gate 1) and `start_url=https://resend.com/login`; C1 files carry the
cookie seed and `start_url=<APP_LANDING_URL>` (recon-frozen, H1). Splitting
by page-group follows B3's size ceilings (one scenario per flow keeps
failures attributable). `goto-*` destinations are recon-frozen hrefs
(H1); ready step_ids are the E-planned strings, adopted per H3.

**File `p1-emails.json`** — start at landing, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `app-ready` | `wait_for` landing ready (recon locator), then `app-settle` 1500 ms | B7.1 (sidebar names/order in chrome DOM), B7.2 switcher half |
| `goto-emails`, `p1-emails-ready` | goto emails list (recon href); wait ready | A1.7, A5.1 (list half), A5.4, B2.8 (dashboard-filter half), B7.2 (Emails CTA label) |
| `p1-open-email-detail`, `p1-email-detail-ready` | click first row (recon selector); wait detail | A1.8, A5.1 (detail half), B1.1, B1.3, B1.4 (detail half), B2.7 |
| `p1-get-emails`, `p1-get-email-detail` | read-only GET candidates (H5) | support A1.7/A5.4/B2.8, B1.4 |

**File `p1-domains.json`** — same landing prefix, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `goto-domains`, `p1-domains-ready` | goto domains list; wait ready | A4.1, A4.2, B1.2, B1.6 (list half), B7.2 (Domains CTA label) |
| `goto-domain-add`, `p1-domain-add-ready` | goto add-domain page (recon href); wait ready; **open only, no submit** | A4.4 (flow half), A4.8, B3.1, B3.2 (pre-submit copy half) |
| `p1-open-domain-detail`, `p1-domain-detail-ready` | click a domain row; wait detail | A4.3, A4.6, A4.7, B1.5, B1.6 (detail half), B3.3 (existing-domain records), B3.4 (mechanism copy), A10.9 (probe) |
| `p1-get-domains`, `p1-get-domain-detail` | read-only GET candidates (H5) | support B1.6, A4.9 dashboard residual |

**File `p1-credentials.json`** — same landing prefix, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `goto-api-keys`, `p1-api-keys-ready` | goto API keys page; wait ready (names/metadata only; never reveal/copy a secret value) | A2.3 (list half), B1.7, B4.2, A10.8 (probe), B7.2 (Create-key CTA label) |
| `p1-api-key-create-ready` | open create form (recon click/goto); wait ready; **open only** | A2.3 (form half), B4.1 (presentation half) |
| `goto-smtp-creds`, `p1-smtp-creds-ready` | goto SMTP credentials page (recon href; page existence itself is a recon finding) | A3.3 (list/warning half), B1.8, B4.4 |
| `p1-smtp-cred-create-ready` | open SMTP create form; wait ready; **open only** | B4.3 (presentation half) |
| `p1-get-api-keys`, `p1-get-smtp-creds` | read-only GET candidates (H5), summaries only | support B4.2, B4.4 |

**File `p1-webhooks.json`** — same landing prefix, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `goto-webhooks`, `p1-webhooks-ready` | goto webhooks page; wait ready | A6.4, B1.9 (list half), B5.3 (list half), B5.4 (test-control label only), A10.10 (controls half), B7.2 (Add-endpoint CTA label) |
| `p1-webhook-create-ready` | open create form; wait ready; **open only** | B5.1 (form half), A10.10 (create half) |
| `p1-open-webhook-deliveries`, `p1-webhook-deliveries-ready` | open deliveries for an endpoint (recon selector); wait ready | B1.9 (delivery half), B5.3 (history half), B5.5 (replay-control label only) |
| `p1-get-webhooks`, `p1-get-webhook-deliveries` | read-only GET candidates (H5) | support B5.3, B1.9 |

**File `p1-usage.json`** — same landing prefix, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `goto-usage`, `p1-usage-ready` | goto usage/metrics page (recon href); wait ready | A6.5, A6.6, A6.7, B1.12, B6.1 (in-account half), B7.3 (usage half) |
| `goto-suppressions`, `p1-suppressions-ready` | goto suppressions page (recon href; may live inside usage — recon decides same-file steps vs separate page) | A5.3, B1.11, B6.2, B7.3 (suppression-table half) |
| `p1-get-usage`, `p1-get-suppressions` | read-only GET candidates (H5) | support B6.1, B6.2 |

**File `p1-settings.json`** — same landing prefix, then:

| step_id (draft) | Action draft | Rows answered |
|---|---|---|
| `goto-settings`, `p1-settings-ready` | goto account/settings (recon href); wait ready; open team/roles area if present (recon click, name copied) | B1.13 (dashboard half), B7.2 (switchers residual, with `app-ready`) |
| `p1-get-settings` | read-only GET candidate (H5), only if recon shows a settings read the page itself makes | support B1.13 |

### H5. Read-only GET `request`-step candidates (paths frozen in recon)

`request` steps run via the page's own `fetch` on the `start_url` origin
only, follow no redirects, and cannot complete on 3xx
(`browserScenarioValues.ts:395-443`). Candidates below name the **purpose**
only; the exact `path` is the same-origin GET path recon observes in the
page's own network events (B3 section 3: "after noting the exact API paths
from network events"), frozen per H3. Draft invariants for every
candidate: `method=GET`, no `json` body, `expected_status=[200]` draft
(recon confirms; omit the field if recon shows another 2xx), `save` only
non-secret identifiers needed to chain a detail GET (for example an email
or domain id returned by the list GET, later sent as `{saved:name}`),
never tokens, secret values, or full credential objects. If recon finds
no underlying GET for a purpose (server-rendered page), drop that
candidate and verdict from the rendered page alone — do not invent an
endpoint to fill the table.

| step_id (draft) | GET purpose (path recon-frozen) | Rows supported |
|---|---|---|
| `p1-get-emails` | emails list as loaded by the list page | A1.7, A5.4, B2.8 |
| `p1-get-email-detail` | single email record for the opened detail row | B1.4 (field set), A1.8 |
| `p1-get-domains` | domains list as loaded by the list page | B1.6, A4.9 residual |
| `p1-get-domain-detail` | single domain + DNS records for the opened detail | B1.5, B1.6, B3.3 |
| `p1-get-api-keys` | key summaries as loaded (prefix/last-used; credential headers and values stay redacted in Evidence) | B4.2, B1.7 |
| `p1-get-smtp-creds` | SMTP credential summaries as loaded | B4.4, B1.8 |
| `p1-get-webhooks` | webhook endpoints as loaded | B5.3, A6.4 |
| `p1-get-webhook-deliveries` | recent deliveries for an endpoint | B5.3, B1.9 |
| `p1-get-usage` | usage summary as loaded by the usage page | B6.1, B1.12 |
| `p1-get-suppressions` | suppression list as loaded | B6.2, B1.11 |
| `p1-get-settings` | settings/team read, only if recon observes one | B1.13 |

Explicitly **not** candidates under read-only P1: any POST/PUT/PATCH/DELETE
`request` step, and any UI submit (send, create-issue, revoke, delete,
verify, test-event, replay). Those exist only as Gate 2 approvals (H6);
without them their rows verdict at most PARTIAL on docs/UI copy (G4).

### H6. Pete approval gates (nothing below is pre-approved by this spec)

- **Gate 0 — provision (blocks all P1).** Pete chooses the auth variant
  (C1 cookie export, C2 disposable test account, or C3 manual SSO then C1)
  and decides the test-account state: a brand-new empty account answers
  list/empty halves only, while detail rows (A1.8, A4.3, B1.1, B3.3, B5.5,
  …) need at least one sent email, one domain with issued DNS records, and
  ideally one webhook endpoint with a delivery. Seeding that state via
  sends/creates is itself Gate 2 territory; an unseeded account is a valid
  (if thinner) recon outcome, recorded as such.
- **Gate 1 — one login submit (C2 only).** Pete approves a single
  credential-submit attempt in that turn. The invisible hCaptcha may
  challenge (G6); a challenge is a finding to record, not a signal to retry
  harder (B3 section 6). Connect mode against Pete's headed, manually
  verified browser needs its own go-ahead. C1 needs no Gate 1 (Pete logs in
  manually outside REA and exports the cookie).
- **Gate 2 — behavioural writes (each item separately; default NO).**
  Issuing a shown-once value: API key (B4.1), SMTP credential password
  (B4.3), webhook signing secret (B5.1). Revoke/delete: API keys (B4.2),
  SMTP credentials (B4.4), domains (A10.9), webhook endpoints (A10.10).
  Domain lifecycle: add-domain submit with a real test domain (A4.8,
  B3.1), duplicate-domain probe (B3.2), verify action (B3.4). Webhook
  actions: send-test-event (B5.4), replay delivery (B5.5). Sends: any real
  send, including test-mode addresses and invalid/unverified/suppressed/
  idempotent-replay probes (A1.5, A5.2, B2.3–B2.6 live halves) — P0-D
  (section I) is spec'd to answer these from docs first, so live sends
  should only be proposed if docs leave a row genuinely open. Without the
  matching Gate 2 item, verdicts on that row stop at PARTIAL (form/copy
  observed, behaviour not exercised), per G4.
- **Gate 3 — freeze and retention.** Pete/B3 approval of the recon freeze
  note (H3) before the verdict run, and confirmation that evidence and
  live scenario files stay outside the repo (B3 sections 3/4, H7).

### H7. Capture config and inspection discipline (canonical reuse)

Identical capture selections to canonical P0 runs, so rerun comparison
stays eligible: `after_each_step` and `at_end` =
`[dom, accessibility, screenshot, url]`; events =
`[console, page-errors, network]` (add `popups` only for an approved C3
recon); network `request_body`/`response_body`/`header_values` all true;
limits = canonical block (`max_events=50000`,
`max_network_transactions=4096`, `max_network_body_bytes=2097152`,
`max_network_body_allocation_bytes=67108864`,
`max_network_header_allocation_bytes=8388608`,
`max_network_metadata_allocation_bytes=8388608`,
`max_event_allocation_bytes=67108864`,
`max_total_event_allocation_bytes=268435456`). No `storage` snapshot by
default (session proof is the landing wait plus authed chrome; declared
secret and cookie values are auto-redacted regardless). Screenshots may
be withheld once secret values are known (B3 section 4) — P1 verdicts
rest on accessibility + DOM, screenshot as layout proof where present.
Inspection per B3 section 5 (summary, per-step artifacts, paged text);
G8 discipline applies unchanged: per-step `complete` with dropped=0
required before any ABSENT call, and the known scenario-level `events`
incompleteness (`equality_eligible=false` on all canonical runs) is noted
on every P1 verdict that leans on network content.

### H8. Coverage reconciliation (49 claim rows + 3 probes)

| File | Claim rows | Probes |
|---|---|---|
| `p1-emails.json` | A1.7, A1.8, A5.1, A5.4, B1.1, B1.3, B1.4, B2.7, B2.8, B7.1 (10) | — |
| `p1-domains.json` | A4.1, A4.2, A4.3, A4.4, A4.6, A4.7, A4.8, B1.2, B1.5, B1.6, B3.1, B3.2, B3.3, B3.4 (14) | A10.9 |
| `p1-credentials.json` | A2.3, A3.3, B1.7, B1.8, B4.1, B4.2, B4.3, B4.4 (8) | A10.8 |
| `p1-webhooks.json` | A6.4, B1.9, B5.1, B5.3, B5.4, B5.5 (6) | A10.10 |
| `p1-usage.json` | A5.3, A6.5, A6.6, A6.7, B1.11, B1.12, B6.1, B6.2, B7.3 (9) | — |
| `p1-settings.json` | B1.13, B7.2 (2) | — |
| **Total** | **49** | **3** |

B7.2 is counted once (settings/chrome row) with its per-page CTA-label
sub-checks riding each list step in H4. Origin split: all 52 rows are
app-group; Origin R vs D per file is decided by recon (H1), so the honest
per-origin count today is "app-group 49+3, origin TBD-by-recon" — a
two-origin split is spec'd (separate files already) but not pre-counted.

### H9. Still unspecified (P1)

Landing URL and origin decision; every app page href; per-page ready
locator where `css h1` fails; row-click selectors and whether lists are
seeded enough to click; every GET path and status; cookie name/flags and
the C1 env-var name; C2 password-step locator and staged-flow behaviour
after email entry; hCaptcha behaviour at submit; whether an SMTP
credentials page exists as a separate page (B4.3/B4.4 assume a surface to
find, not a known page); whether suppressions lives inside usage;
settings/team surface shape for B1.13. Each item closes in recon (H3)
or a H6 gate — none is silently assumed by these specs.

## I. P0-D scenario specs for the 18 blank NOW rows (B2, 2026-12-18)

Capture-ready specs B1 can run with no new planning and no Pete gate
(public docs, Origin R, no credentials, no submits). B3 adopts them into
the capture plan (closing G9); B1 runs them. No verdict changes here:
these 18 claim rows (section G still-blank list) plus probe A10.1 stay
blank until P0-D evidence lands and B2 grades it. URL provenance per
destination: **captured** (canonical P0-B pages/steps), **nav-confirmed**
(exact path named in captured navs, G2 update in section F), or
**RECON-FROZEN** (destination copied from evidence in the recon procedure
below before the verdict run). Wait pattern everywhere: `wait_for` +
`css h1` visible, timeout 20000 ms (all captured docs pages expose an
`h1`; `role=heading` does not validate), plus a 1500 ms `*-settle` step;
gotos use `wait_until: load`, timeout 30000 ms. Capture config identical
to canonical P0-B (H7 block; network bodies on — schema rows need `NET`
per section E). Step_ids reuse executed P0-B strings where the step means
the same thing (`docs-ready`) and reserve new `goto-*`/`*-ready`/`*-settle`
strings in B1's style; freeze rule as H3 (identical ids + selections
across reruns).

Recon procedure for the two RECON-FROZEN destinations (Sending reference,
Domains reference — behind collapsed nav groups in canonical text, URLs
not captured, G2 update): (1) offline first — search canonical
`p0b-run2-evidence.json` DOM/accessibility for `href`s containing
`sending`/`domains` (collapsed-group links may still be in DOM); (2) if
absent, a short non-verdict recon capture starting at
`https://resend.com/docs/api-reference/introduction` that clicks the nav
group buttons (click locators = exact accessible names copied from
canonical accessibility text; the index lists sidebar groups `Emails`
(Sending, Receiving, Templates) and `Platform` (Domains, …)) and records
each resulting URL artifact; (3) freeze the exact destination strings in
the plan amendment, then run the verdict files below unchanged. If no
click path reaches a reference page, record that finding and verdict the
guide-level fallback surfaces captured instead — B2 grades then, not now;
this spec does not invent a URL to fill the gap. The same offline search
covers SMTP: no SMTP link appeared in any captured nav (G2 update), so no
SMTP file is spec'd; A3.1/A3.2 keep their PARTIAL docs-half status unless
recon surfaces a real page.

**File `p0d-errors.json`** (both destinations nav-confirmed; specimen
validated 2026-12-18: `{"valid":true,"actions":6,"secrets":0}`):

| step_id | Action | Destination | Rows answered |
|---|---|---|---|
| `docs-ready` | `wait_for` css `h1` | start `https://resend.com/docs/api-reference/introduction` (captured) | anchor/reuse |
| `goto-errors`, `errors-ready` | goto; wait ready | `https://resend.com/docs/api-reference/errors` (nav-confirmed) | A1.5, B2.10 |
| `goto-limits`, `limits-ready`, `limits-settle` | goto; wait ready; settle 1500 ms | `https://resend.com/docs/api-reference/rate-limit` (nav-confirmed) | residuals: A8.3, A10.13 |

**File `p0d-webhooks.json`** (destination nav-confirmed; specimen validated
2026-12-18: `{"valid":true,"actions":4,"secrets":0}`):

| step_id | Action | Destination | Rows answered |
|---|---|---|---|
| `docs-ready` | `wait_for` css `h1` | start `https://resend.com/docs/api-reference/introduction` (captured) | anchor/reuse |
| `goto-webhooks`, `webhooks-ready`, `webhooks-settle` | goto; wait ready; settle 1500 ms | `https://resend.com/docs/webhooks/introduction` (nav-confirmed) | A6.1, A6.2, B1.10, B5.2; residual A10.7 (signing method) |

**File `p0d-sending.json`** (Sending reference RECON-FROZEN; guide
destinations are stem+slug candidates from G2-update nav evidence —
hrefs confirmed in recon step (1)/(2) before freezing):

| step_id | Action | Destination | Rows answered |
|---|---|---|---|
| `docs-ready` | `wait_for` css `h1` | start `https://resend.com/docs/api-reference/introduction` (captured) | anchor/reuse |
| `goto-sending-ref`, `sending-ref-ready` | goto; wait ready | Sending reference page (**RECON-FROZEN** per procedure above) | A1.2, A1.6, A1.10, B2.1, B2.2, B2.3, B2.5, B2.9; residuals A1.4 (send half), A4.10 (send half) |
| `goto-idempotency-guide`, `idempotency-guide-ready` | goto; wait ready | `/docs/dashboard/emails/idempotency-keys` (candidate, href-confirm in recon) | B2.4; residual A9.2 |
| `goto-suppressions-guide`, `suppressions-guide-ready`, `sending-settle` | goto; wait ready; settle 1500 ms | `/docs/dashboard/emails/email-suppressions` (candidate, href-confirm in recon) | B2.5 (guide half) |

**File `p0d-domains.json`** (Domains reference RECON-FROZEN; add-domain
guide path nav-confirmed per G2 update, href re-confirmed in recon):

| step_id | Action | Destination | Rows answered |
|---|---|---|---|
| `docs-ready` | `wait_for` css `h1` | start `https://resend.com/docs/knowledge-base/introduction` (captured; its nav carries a Domains group) | anchor/reuse |
| `goto-domains-ref`, `domains-ref-ready` | goto; wait ready | Domains reference page (**RECON-FROZEN** per procedure above) | A4.5, A4.9, A4.10 |
| `goto-add-domain-guide`, `add-domain-guide-ready`, `domains-settle` | goto; wait ready; settle 1500 ms | `https://resend.com/docs/add-a-domain` (nav-confirmed) | supports A4.5/A4.10 (onboarding-sender wording) |

Coverage: errors file 2 rows (A1.5, B2.10), webhooks file 4 (A6.1, A6.2,
B1.10, B5.2), sending file 9 (A1.2, A1.6, A1.10, B2.1, B2.2, B2.3, B2.4,
B2.5, B2.9) plus probe A10.1 (cc/bcc/replyTo in the same schema capture),
domains file 3 (A4.5, A4.9, A4.10) — **18 claim rows + 1 probe**, all on
Origin R, spec count per origin: R=18 (+1 probe), app-group=0. Residuals
noted in-table (A1.4, A4.10, A9.2, A10.7, A8.3, A10.13) ride along but are
already graded or probe-only; B2 counts them separately when grading.
G8 applies with full force here: field-absence verdicts (A1.10 template
fields, B2.2 closed schema, A10.1 cc/bcc/replyTo) require the paged
full-text inspection of B3 section 5 plus per-step completeness on the
captured schema page; a truncated capture supports no ABSENT call.

## J. What remains unspecified overall

P1: everything in H9 (origin/landing, hrefs, locators, GET paths, cookie
facts, password-step behaviour, seeded account state) plus all H6 Pete
gates. P0-D: the Sending and Domains reference destination strings
(recon procedure, section I), href confirmation for the two
dashboard-guide candidates, and whether an SMTP docs page exists at all.
Plan-side: B3 adoption of sections H/I step_ids and destinations into
`resend-capture-plan.md`, and the G6 freeze note after recon. The P2
close-out addendum in section G (claim #1743) leaves the counts exactly as
the `a27acd72f0` fill graded them (NOW 4 CONFIRMED / 1 REFUTED / 12 PARTIAL
/ 18 blank; P1 blank), with the A3.2 and A10.4 cells extended at snippet
level only. The 18 blank NOW rows stay blank until B1 runs the section I
P0-D files and B2 grades that evidence, which completes milestone 3.

## K. P0-D verdict worksheet for the 18 blank NOW rows + probe A10.1 (B2, 2026-12-18, claim #1746; doc-only prep)

Prepared from B1's validated scenario files only
(`/tmp/rea-evidence/p0d-{errors,webhooks,sending,domains}.json`; validate
outputs all `{"valid":true,...,"secrets":0}`, actions 6/4/8/6). No P0-D
evidence is graded here and no section E verdict cell changes: all 19 rows
below stay blank until a later grading slice opens the named step, quotes
the captured text, and records a `p0d-<file>-run1/<step_id>` handle in the
E cell. Run-1 evidence/summary files now sit beside the scenarios in
`/tmp/rea-evidence/`; this worksheet maps steps to observations from the
claim wording (sections A/B) and expected observations (section E), not
from evidence contents. `NET` in section E is corroboration only here:
the P0-D files contain no `request` steps, so page verdicts rest on
accessibility + DOM at the named step.

Shared grading rules:

- **CONFIRMED**: captured text at the named step states every element of
  the prototype claim (all sub-claims), equivalently worded. **REFUTED**:
  captured text states an incompatible value, shape, or behaviour for the
  claim (for absence/closed claims: the supposedly absent item is
  present). **PARTIAL**: some sub-claims confirmed and others unstated,
  contradicted in part, or behaviourally unprobed; name which sub-claim
  falls where. A row whose target text is not on the captured page stays
  **blank with a reason**; silence is never graded as contradiction.
- **G8 (absence discipline)**: any ABSENT or closed-schema call (B2.2,
  A1.10, A10.1, event-list completeness in A6.1, no-list-operation in
  A4.9) requires per-step `completeness=complete` with dropped=0, the
  limitations check, and the paged full-text inspection of B3 section 5
  on that step. A truncated step supports no absence call. Scenario-level
  `events` incompleteness (canonical-run precedent, section G) blocks
  event/network equality claims only, not A+D page-text verdicts.
- **Docs-only cap (G4)**: P0-D runs no sends, so behavioural halves (live
  400/403 bodies, idempotent replay, suppressed-recipient send) cannot be
  probed; those sub-claims cap at PARTIAL on docs text alone. P2 bundle
  strings are excluded as a verdict basis (section E rule, section G
  close-out).

### K1. `p0d-sending.json` (9 claim rows + probe A10.1)

| Row | P0-D step (page) | Exact observation needed | Verdict rule |
|---|---|---|---|
| A1.2 | `sending-ref-ready` (`/docs/api-reference/emails/send-email`), A+D | Verbatim `from` schema type/format and any display-name example (`Name <addr>`) | CONFIRMED if schema/examples accept display-name-plus-address string; REFUTED if schema allows only bare address or object form; PARTIAL if display name appears only in an example with no schema statement |
| A1.6 | `sending-ref-ready`, A+D | Required markers for `from` and `subject`; any stated server defaults when omitted | CONFIRMED only if docs state defaults for omitted fields; REFUTED if complete schema marks both required with no defaults stated; PARTIAL if split (one required, one defaulted) or requiredness unstated for either |
| A1.10 | `sending-ref-ready`, A+D | Whether the schema field list contains template/template_id and variables fields; any template-feature text on the page | CONFIRMED if schema accepts template + variables; REFUTED if G8-complete schema omits both; PARTIAL if only one of the pair present, or templates exist as a separate feature with no send fields |
| B2.1 | `sending-ref-ready`, A+D | Every stated numeric limit verbatim: `from` length; `to` count and email format/length; `subject` length; html/text sizes and at-least-one rule | Grade five sub-limits separately: CONFIRMED = every stated Resend number matches prototype; REFUTED = a stated number contradicts; PARTIAL = any sub-limit unstated (an unpublished number is never a contradiction) |
| B2.2 | `sending-ref-ready`, A+D | Exhaustive accepted send-field list from the schema (paged full-text inspection) | REFUTED if any prototype-absent field (cc/bcc/replyTo/attachments/tags/headers/scheduledAt/template/variables/receiving) is accepted; CONFIRMED only on a G8-complete schema containing none of them; PARTIAL if the captured field list is truncated or example-only so extras cannot be excluded |
| B2.3 | `sending-ref-ready` primary (`errors-ready` residual for shape), A+D | Verified-domain requirement for `from`; unverified-sender error code/status and message/shape if stated | CONFIRMED if docs state requirement + 403 shape; REFUTED if docs permit unverified sending (outside named onboarding/test exceptions) or state a different code; PARTIAL if only one half stated; live 403 unprobed (G4 cap) |
| B2.4 | `idempotency-guide-ready` (`/docs/dashboard/emails/idempotency-keys`) primary, `sending-ref-ready` residual, A+D | Exact idempotency header name, scope, replay behaviour/status code, retention window if stated | CONFIRMED if header name, scope and replay-with-200 match; REFUTED if docs state a different header or no idempotency support on the G8-complete dedicated guide; PARTIAL if header stated but replay status/retention unstated |
| B2.5 | `suppressions-guide-ready` (`/docs/dashboard/emails/email-suppressions`) primary, `sending-ref-ready` residual, A+D | Suppressed-recipient send behaviour (blocked/error vs silent drop); event name, status and field names if published | CONFIRMED only if docs state block-on-suppressed plus `email.suppressed` event and suppressed-status fields; REFUTED if docs state silent drop/accept; PARTIAL if behaviour stated but exact event/field names unpublished (expected ceiling) |
| B2.9 | **No dedicated step in any P0-D file** (nearest: `sending-ref-ready`) | Retrieve-single-email method/path and success/404 response shape | Stays blank unless the send-email page itself documents retrieve method/path and 200/404 shape; a nav href alone supports at most an existence note, never CONFIRMED/REFUTED on response shape. Needs a retrieve-page capture (new step) to grade |
| A10.1 (probe) | `sending-ref-ready`, A+D | Presence/absence of each of cc, bcc, replyTo in the schema field list | PRESENT-NOT-CLAIMED if any of the three appears (record which); ABSENT only if the G8-complete schema omits all three; otherwise record per-field present/absent-unclear and do not call ABSENT |

### K2. `p0d-errors.json` (2 claim rows)

| Row | P0-D step (page) | Exact observation needed | Verdict rule |
|---|---|---|---|
| A1.5 | `errors-ready` (`/docs/api-reference/errors`), A+D | Validation-error HTTP status and envelope field names verbatim for the invalid-recipient/validation class | CONFIRMED if docs state 400 with `error` envelope for validation; REFUTED if the validation class states a different status/envelope; PARTIAL if generic envelope only (no validation-specific status) or status only; live 4xx unprobed (G4 cap) |
| B2.10 | `errors-ready`, A+D | Complete invalid-request envelope example with every field name verbatim | CONFIRMED if the envelope shows `{error, details}` equivalently; REFUTED if the stated envelope shape differs (needs the complete example on the page, G8); PARTIAL if the example shows only part of the envelope or describes fields without an example |

### K3. `p0d-webhooks.json` (4 claim rows)

| Row | P0-D step (page) | Exact observation needed | Verdict rule |
|---|---|---|---|
| A6.1 | `webhooks-ready` (`/docs/webhooks/introduction`), A+D (+NET corroboration) | Full webhook event-type list verbatim (including clicked/delayed/failed if present) | CONFIRMED if the authoritative list contains all five prototype types (sent/delivered/bounced/complained/opened; extras recorded); PARTIAL with missing types named verbatim if the overlap is partial; list completeness needs G8 before any missing-type call |
| A6.2 | `webhooks-ready`, A+D (+NET corroboration) | Sample webhook payload with every field name verbatim | CONFIRMED if a sample carries id/type/emailId/to/timestamp equivalents (record Resend's field names verbatim); REFUTED if a complete sample omits/renames them incompatibly; PARTIAL if the sample is partial; stays blank if the introduction page carries no sample payload (deeper payload pages are not captured) |
| B1.10 | `webhooks-ready`, A+D (+NET corroboration) | Authoritative subscribable event list and any stated default subscription (dashboard subscription UI is the P1 residual per section E) | CONFIRMED only if the list equals delivered/bounced/complained/opened/clicked AND default delivered-only is stated; REFUTED if list or default contradicts; PARTIAL if the list is captured but the default is unstated. Grade independently of A6.1 against the same captured list (resolves the A6.1/B1.3/B1.10 conflict per row) |
| B5.2 | `webhooks-ready`, A+D | Webhook URL restriction/validation copy (private/loopback/link-local/`.local`/non-http(s) rejection) | CONFIRMED if docs state equivalent SSRF restrictions; PARTIAL ceiling if the introduction page is silent (form-level validation is a P1 residual; silence is never REFUTED); REFUTED only if docs explicitly allow such URLs or state no validation |

### K4. `p0d-domains.json` (3 claim rows)

| Row | P0-D step (page) | Exact observation needed | Verdict rule |
|---|---|---|---|
| A4.5 | `domains-ref-ready` (`/docs/api-reference/domains/list-domains`) + `add-domain-guide-ready` (`/docs/add-a-domain`), A+D | DKIM signing statement per surface (API vs SMTP vs campaigns/broadcasts); DKIM record text | CONFIRMED only if docs state DKIM signing for both transactional/API and campaign/broadcast surfaces (the SMTP half has no captured page: record as residual); REFUTED if docs state signing optional/off for a surface; PARTIAL if only DKIM records/concepts are shown without a per-surface signing statement (expected ceiling) |
| A4.9 | `domains-ref-ready`, A+D (+NET corroboration) | List endpoint method/path and response fields verbatim | CONFIRMED if the reference publishes a list endpoint (record Resend's method/path verbatim) with response fields; REFUTED if the G8-complete domains reference contains no list operation; PARTIAL if the endpoint is named but response fields unstated |
| A4.10 | `add-domain-guide-ready` + `domains-ref-ready`, send half at `sending-ref-ready`, A+D | Unverified-domain send rule and onboarding/test-sender limits verbatim | CONFIRMED if captured text states unverified domains are blocked from sending plus onboarding/test limits; REFUTED if docs permit unverified sending generally; PARTIAL if the onboarding sender is named without a blocking rule, or the rule stated without limits. Cross-file: grade only after all three steps are inspected |

### K5. Coverage, residuals, and rows the P0-D scenarios still cannot (fully) answer

Worksheet rows: **19 (18 claim rows + 1 probe)** — errors 2, webhooks 4,
sending 9 + probe A10.1, domains 3. Dedicated ready-step coverage: 18/19.
Verdict cells changed by this worksheet: **0** (NOW counts unchanged: 4
CONFIRMED / 1 REFUTED / 12 PARTIAL / 18 blank; probes 9
PRESENT-NOT-CLAIMED / 1 blank). Residuals riding the same steps but
outside the 19 (already graded or probe-only; the grader may extend their
notes, never their counts): `limits-ready` (A8.3, A10.13), `webhooks-ready`
signing method (A10.7), `sending-ref-ready` send-half status/envelope
(A1.4), `idempotency-guide-ready` (A9.2 residual).

Still cannot be answered from the validated P0-D steps as written:

- **Hard gap (no step exists): B2.9.** No P0-D file captures a
  retrieve-email reference page, so its method/path and 200/404 shape
  cannot be graded from P0-D evidence; a new capture step is needed.
- **Page-content risks (answerable only if the captured page happens to
  carry the text; otherwise PARTIAL ceiling or blank per K1-K4 rules):**
  A6.2 (sample payload may live on deeper payload pages, not the
  introduction), B5.2 (restriction copy is likely form-level, a P1
  residual), B1.10 default-subscription half, B2.5 exact
  `email.suppressed`/status field names, A4.5 per-surface signing halves
  for SMTP and broadcasts (no SMTP page captured), A1.10 template product
  surface (no templates page captured; send-schema half only), B2.1
  numeric sub-limits (docs may publish only a subset of the five).
- **Behavioural halves (all files):** live validation 400, unverified
  403, idempotent replay, and suppressed-recipient send require a send
  go-ahead (G4) and are outside P0-D by design; docs text caps them at
  PARTIAL no matter what the pages say.

No other row is unspecified: every remaining blank NOW row and probe
A10.1 maps above to an executed step_id, an exact observation, and a
verdict rule. Milestone 3 completes only when B1's run-1 P0-D evidence is
inspected step-by-step under these rules and the 19 verdicts are filled
in a separate grading slice.

## L. P0-D grading addendum (B2, 2026-12-18, claim #1754; doc-only)

Graded strictly under section K against canonical P0-D run1 evidence,
hashes recomputed before grading and matching the dispatch: errors
12,702,594 B `72619607...dee20`, webhooks 8,639,683 B `0b3d3d5c...9b7d90`,
sending 19,922,921 B `39ae2e53...fc51`, domains 14,957,861 B
`19af7fdd...55fc6b`. G8: every step in all four runs is `completed` with
per-step `completeness=complete`, dropped=0; scenario-level events
incompleteness (`missing=[events]`, retained 537/400/885/704) blocks
network equality only, per section K. Full accessibility text was paged
for each named step; DOM was checked for hidden/schema text (SVG-path
false positives for 403/422 on the sending page disregarded).

Counts by parsing section E (pipe-aware). Before: NOW claims (35)
CONFIRMED 4 / REFUTED 1 / PARTIAL 12 / blank 18; NOW probes (10)
PRESENT-NOT-CLAIMED 9 / blank 1 (A10.1). After: NOW claims CONFIRMED 8 /
REFUTED 4 / PARTIAL 20 / blank 3; NOW probes PRESENT-NOT-CLAIMED 10 /
blank 0. P1 (49 claims + 3 probes) and N/A (18) untouched and blank.
16 of the 19 worksheet rows filled; A10.7 and all other residual cells
unchanged (A10.7 stays PARTIAL: intro carries only a verify-requests
link, no svix/whsec strings).

Filled: A1.2 CONFIRMED, A1.5 PARTIAL, A1.6 REFUTED, A1.10 CONFIRMED,
A4.5 PARTIAL, A4.9 CONFIRMED, A4.10 CONFIRMED, A6.1 PARTIAL, B1.10
PARTIAL, B2.1 PARTIAL, B2.2 REFUTED, B2.3 PARTIAL, B2.4 PARTIAL,
B2.5 REFUTED, B2.10 PARTIAL, probe A10.1 PRESENT-NOT-CLAIMED
(cc/bcc/replyTo all present as optional string|string[]).

Still blank, with reasons (E cells left empty; no evidence invented):

- **B2.9 (retrieve-email)**: no step in any P0-D file. The sending-ref
  nav lists `GET Retrieve Sent Email` at
  `/docs/api-reference/emails/retrieve-email`, but that page was not
  captured, so method/path shape beyond the nav label and the 200/404
  response shape cannot be graded. Pending B1's parallel retrieve
  capture; grade in a later slice.
- **A6.2 (sample webhook payload)**: the captured webhooks intro page
  carries no sample payload (prose only: a JSON payload with metadata
  like from/to/status). Per section K it stays blank; needs the linked
  Event types page or a specific event page capture.
- **B5.2 (webhook URL SSRF restrictions)**: the intro page is silent on
  URL restrictions/validation. Per section K silence is never REFUTED
  and supports no grade; needs the linked create-webhook page (form
  validation remains a P1 residual).

Residual gaps and caps carried forward: A4.5 stays PARTIAL (DKIM
records/concepts only, no per-surface signing statement; SMTP half has
no captured page) pending B3's create-domain capture in parallel;
A4.9's response fields rest on the docs Response example (no DKIM/
records fields on list-domains); behavioural halves remain G4-gated
(live 400 for A1.5, live 403 for B2.3, live replay for B2.4, live
suppressed send for B2.5); P1 rows await Pete's route decision.

Premise discrepancies found while grading (flagged for Proof): the
dispatch/B1-index statement that list-domains has no response fields
does not hold for the captured accessibility tail, which contains a
Response example (`object`/`has_more`/`data[{id,name,status,
created_at,region,open_tracking,click_tracking,capabilities}]`);
A4.9 is graded CONFIRMED on that example under the literal section K
rule. A4.10 is likewise CONFIRMED on cross-page captured text
(add-domain verified-before-send rule plus the errors-page 403
unverified-domain and testing-own-address entries), not on
list-domains. A6.1/B1.10 are capped at PARTIAL because the rendered
intro page states no verbatim event list or default (DOM nav titles
were treated as nav metadata, not a page list). B2.5 is REFUTED under
the section K row rule (docs state skip/silent drop, not a
send-blocking error; the `suppressed` log status corroborates only
that sub-claim).

Milestone 3 statement: for NOW rows the evidence comparison is complete
except the three named blank claims above (B2.9, A6.2, B5.2) and the
residual caps listed here; P1 scope is excluded by design pending
Pete's route decision. No milestone was ticked by this slice
(Organizer ticks after verifying the head).

## L2. Follow-on grading addendum (B2, 2026-12-18, claim #1763; doc-only)

Graded strictly under section K against B1's retrieve capture and B3's
create-domain capture, hashes recomputed before grading and matching
the dispatch: retrieve 10,718,440 B `54fe38be...3008f`
(`p0d-retrieve-run1-evidence.json`), create-domain 11,174,121 B
`f9f58314...2163` (`p0d-createdomain-run1-evidence.json`); the four
P0-D run1 hashes were also re-verified unchanged. G8: in both new
runs every step is `completed` with per-step
`completeness=complete`, dropped=0; scenario-level events
incompleteness (`missing=[events]`) blocks network equality only,
per section K. Full accessibility text was paged for
`retrieve-email-ready` and `create-domain-ref-ready`; DOM was
searched for hidden error/signing text (hits noted below).

Counts by parsing section E (pipe-aware). Before: NOW claims (35)
CONFIRMED 8 / REFUTED 4 / PARTIAL 20 / blank 3 (A6.2, B2.9, B5.2);
NOW probes (10) PRESENT-NOT-CLAIMED 10 / blank 0. After: NOW claims
CONFIRMED 8 / REFUTED 4 / PARTIAL 22 / blank 1 (A6.2 only); probes
unchanged. P1 (49 claims + 3 probes) and N/A (18) untouched and blank.

- **B2.9 PARTIAL** (was blank): `retrieve-email-ready` states
  "Retrieve a single sent email.", `GET /emails/:email_id` (path
  param `id` string required, "The Email ID."), Node
  `resend.emails.get(...)`, and a Response example with fields
  `object:"email"`, `id`, `message_id`, `to`, `from`, `created_at`,
  `subject`, `html`, `text`, `bcc`, `cc`, `reply_to`, `last_event`,
  `scheduled_at`, `tags[{name, value}]`. The 404 half is unstated:
  accessibility+DOM contain 0 hits for `404`/`not_found` on that
  page, and the errors-page `not_found` entry (Status 404, "The
  requested endpoint does not exist.", "Change your request URL to
  match a valid API endpoint.") is endpoint-level, not an
  unknown-email-id shape. Under the shared section K rule
  (CONFIRMED needs every element) that is PARTIAL, naming the
  unstated half in the E cell.
- **A4.5 stays PARTIAL** (E-cell note refreshed, verdict unchanged):
  the create-domain page answers the response object plus DKIM/SPF
  record text (`{record:"DKIM", name:"resend._domainkey", type:"TXT",
  value:"p=MIGf...", status:"not_started", ttl:"Auto"}`; SPF MX
  `feedback-smtp.us-east-1.amazonses.com` and TXT
  `v=spf1 include:amazonses.com ~all`), confirming B3's finding
  plainly: record text, not signing-per-surface. Per K4, record text
  alone caps PARTIAL, so no upgrade. Accessibility has 0 hits for
  signing/signs/signed/transactional/campaign; DOM signing hits are
  only webhook "Rotate Signing Secret" nav metadata.
- **A4.9 CONFIRMED and A4.10 CONFIRMED stand** (cells unchanged):
  re-checked against `create-domain-ref-ready` text, which contains
  no quoted contradiction. The create Response (`POST /domains`;
  `id`, `name`, `created_at`, `status`, `open_tracking`,
  `click_tracking`, `tracking_subdomain`, `capabilities`,
  `records[]`, `region`) is consistent with the list-domains fields
  already cited for A4.9, and the create page nowhere permits
  unverified sending, so A4.10's verified-before-send basis
  (add-domain guide plus errors-page 403) is undisturbed.
- **B5.2 PARTIAL** (was blank): graded per K3 as written ("PARTIAL
  ceiling if the introduction page is silent (silence is never
  REFUTED)"). Section L left the cell blank on "silence supports no
  grade" wording, which is inconsistent with K3's ceiling; this
  addendum resolves it by grading PARTIAL (silent intro, form-level
  P1 residual). Silence re-verified on `webhooks-ready`:
  accessibility 0 hits for
  localhost/loopback/private/SSRF/169.254/.local/validation; the
  sole DOM hit is a `revalidation-jwt` flag name.
- **A6.2 stays blank** this slice: the webhooks introduction page
  carries no sample payload; deeper pages (event-types / specific
  event pages) are a separate capture slice, per dispatch.

Residual gaps carried forward: A6.2 (sole blank NOW claim; needs a
deeper-payload capture); B2.9 unknown-email-id 404 shape unstated on
captured pages (a live probe needs credentials under the P1 route);
A4.5 per-surface DKIM signing for API/SMTP/broadcasts unstated (the
SMTP half still has no captured page); behavioural halves remain
G4-gated; P1 rows await Pete's route decision.

Milestone 3 statement: for NOW scope, 34/35 claims and 10/10 probes
now carry verdicts, with A6.2 the sole blank claim plus the named
caps above. No milestone was ticked by this slice (Organizer ticks
after verifying the head).

## L3. Final NOW grading addendum (B2, 2026-12-18, claim #1773; doc-only)

Graded strictly under section K against B3's webhookpages capture,
hashes recomputed before grading and matching the dispatch:
evidence 21,708,855 B `33fc63cc...344b49`
(`/tmp/rea-evidence/p0d-webhookpages-run1-evidence.json`) and notes
12,435 B `1f37a961...3976545`
(`/tmp/rea-evidence/WEBHOOKPAGES-NOTES-B3.md`). G8: steps 0-10 are
all `completed` with per-step `completeness=complete`, dropped=0,
retained=888; scenario-level events incompleteness
(`missing=[events]`) blocks network equality only, per section K.
Full accessibility `main` text was paged for
`event-types-settle`, `create-webhook-settle` and
`verify-webhooks-settle` (quotes below verified in the evidence,
with B3's note used only as an observation index); DOM was searched
for the B5.2 absence terms (0 hits each for SSRF, loopback and
169.254 on all three settle steps).

Counts by parsing section E (category-delimiter parse, so the pipe
inside A10.1's verdict cell cannot shift columns). Before: NOW
claims (35) CONFIRMED 8 / REFUTED 4 / PARTIAL 22 / blank 1 (A6.2
only); NOW probes (10) PRESENT-NOT-CLAIMED 10 / blank 0. After: NOW
claims CONFIRMED 10 / REFUTED 5 / PARTIAL 20 / blank 0; probes
unchanged at PRESENT-NOT-CLAIMED 10 / blank 0. P1 (49 claims + 3
probes) and N/A (18) untouched and blank.

- **A6.2 CONFIRMED** (was blank): `create-webhook-settle` lead-in
  "The webhook will send a JSON payload to your endpoint with the
  event details. For example:" precedes one sample body whose
  top-level fields are `type`, `created_at` and `data`. Verbatim
  equivalents recorded: prototype `type` = `type` ("email.bounced"),
  `timestamp` = `created_at`, `emailId` = `data.email_id`, `to` =
  `data.to` (array `["delivered@resend.dev"]`), with `data` also
  carrying `broadcast_id`, `created_at`, `message_id`, `from`,
  `subject`, `template_id`, `bounce` (`message`, `subType`, `type`)
  and `tags` (`category`). No top-level `id`, `emailId` or
  `timestamp` name appears in the sample body; the verdict rests on
  K3's equivalents wording with Resend's names recorded in the E
  cell. The verify page's SDK header mapping (`id` from `svix-id`,
  `timestamp` from `svix-timestamp`) was not counted as sample
  payload fields. The event-types page itself carries no sample
  JSON (only the Inbox Events note that every inbox event's `data`
  has `source` and `inbox_id`).
- **A6.1 CONFIRMED** (was PARTIAL): `event-types-settle` states
  "List of supported event types and their payload." and lists
  under Email Events `email.bounced`, `email.clicked`,
  `email.complained`, `email.delivered`, `email.delivery_delayed`,
  `email.failed`, `email.opened`, `email.received`,
  `email.scheduled`, `email.sent` and `email.suppressed`, which
  contains all five prototype types (`email.sent`,
  `email.delivered`, `email.bounced`, `email.complained`,
  `email.opened`) with the six further email codes (and the
  Domain, Contact, Suppression, Topic and Inbox codes, 37 total)
  recorded as extras per K3. This replaces the L/L2 intro-page cap:
  the verbatim page list the intro only linked to is now captured.
- **B1.10 REFUTED** (was PARTIAL): graded independently of A6.1
  against the same list, per K3. The create page's step 2 ("Select
  all events you want to observe") and its note "View all possible
  event types and their webhook payload responses" tie the
  37-code list to what can be subscribed to. That list contains
  the five prototype codes (`email.delivered`, `email.bounced`,
  `email.complained`, `email.opened`, `email.clicked`) but also 32
  further codes, so it does not equal the prototype five, and no
  delivered-only default is stated on the event-types, create or
  verify mains (the create page's two `default` hits are
  `export default` in code; `delivered only` has 0 hits). K3
  reserves CONFIRMED for equality plus a stated delivered-only
  default, and REFUTED for a list that contradicts; the
  PARTIAL-if-default-unstated clause would apply to an equal list
  with a silent default, which this is not. Dashboard subscription
  UI remains the P1 residual named in section E.
- **B5.2 PARTIAL, basis extended** (verdict unchanged from L2):
  the introduction page silence stands, and the deeper pages add
  only form-direction copy, not SSRF restrictions. Create step 2
  says "Add your publicly accessible HTTPS URL"; the only
  `localhost` hit in any of the three mains is the dev-tunnel tip
  ("you can create a tunnel to your localhost server using a tool
  like ngrok", example `https://example123.ngrok.io/api/webhook`).
  `SSRF`, `loopback`, `private IP`, `RFC1918`, `169.254`, `.local`,
  `non-http` and `validation` all have 0 hits in the
  event-types, create and verify mains. "Publicly accessible
  HTTPS" is not an equivalent SSRF statement (no private,
  loopback or link-local range, and no rejection, is stated), so
  K3's PARTIAL ceiling still applies and silence is never
  REFUTED; form-level validation on the actual create form
  remains a P1 residual (no form was opened in this docs capture).
- **A10.7 PRESENT-NOT-CLAIMED, basis strengthened** (category
  unchanged): `verify-webhooks-settle` states "Learn how to use
  the signing secret to verify your webhooks." and "Webhook
  signing secrets are used to validate the payload data sent to
  your application from Resend.", gives the raw-body tip ("Make
  sure that you’re using the raw request body when verifying
  webhooks. The cryptographic signature is sensitive to even the
  slightest change."), the SDK call `resend.webhooks.verify`
  mapping `id`/`timestamp`/`signature` from the `svix-id`,
  `svix-timestamp` and `svix-signature` headers with
  `webhookSecret: process.env.RESEND_WEBHOOK_SECRET`, and the
  manual route ("Alternatively, you can manually use the Svix
  libraries and manually pass it the headers, body, and webhook
  secret."; `new Webhook(secret)`; `wh.verify(payload, headers)`).
  The probe category stays PRESENT-NOT-CLAIMED because section
  E-A10 probes are counted separately from claims and record
  Resend presence, not prototype agreement; capturing the method
  strengthens the basis without changing the category.

Residual gaps carried forward: no NOW claim or probe is blank
after this slice. Named caps remain as recorded in L/L2 (B5.2
form-level validation and B1.10 default/dashboard subscription
UI are P1 residuals; B2.9 unknown-email-id 404 shape unstated;
A4.5 per-surface signing unstated; behavioural halves G4-gated;
per-event payload pages linked from event-types were not captured
beyond the create page's single `email.bounced` sample); P1 rows
await Pete's route decision.

Milestone 3 statement: for NOW scope, 35/35 claims and 10/10
probes now carry verdicts, with no blank NOW rows. No milestone
was ticked by this slice (Organizer ticks after verifying the
head).
