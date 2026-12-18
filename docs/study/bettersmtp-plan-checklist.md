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
| A1.2 | P0-B docs/send | docs-send-ready* | A+D | Docs show the accepted `from` format, including whether a display name is supported | NOW | |
| A1.3 | P0-B docs/send | docs-send-ready* | A+D | Docs state whether `to` is a single address or an array, and any max-recipients-per-send number | NOW | PARTIAL (p0a-run3/home-ready DOM snippets): TypeScript snippet sends to as an array, wget snippet as a string; max recipients not captured |
| A1.4 | P0-B docs/send | docs-send-ready* | A+D, NET | Docs example response shows the success status code and whether an `id` field (and what envelope) is returned | NOW | PARTIAL (p0a-run3/home-ready demo copy shows HTTP 200 with an id; p0b-run2/api-ready code table lists 200 and no 201): prototype 201/envelope not observed; Sends reference uncaptured |
| A1.5 | P0-B docs/errors* | docs-errors-ready* | A+D | Docs state the validation-error status and error envelope for an invalid recipient (a live 4xx probe needs a send go-ahead, see F) | NOW | |
| A1.6 | P0-B docs/send | docs-send-ready* | A+D | Docs show `from` and `subject` as required fields with no server defaults stated, or the defaults if stated | NOW | |
| A1.7 | P1 emails | p1-emails-ready | A+D+SS, NET | Emails list surface with pagination/filter params; any list endpoint in docs is a secondary sub-check | P1 | |
| A1.8 | P1 email detail* | p1-email-detail-ready | A+D+SS | Email detail field labels verbatim: which of id/from/to/subject/status/timestamps/(latency) are shown | P1 | |
| A1.9 | P0-A home/pricing | home-ready, pricing-ready | A+D | Only if Resend itself publishes latency or performance numbers; the prototype 90-180 ms mock is not a claim | N/A | |
| A1.10 | P0-B docs/send, docs/templates* | docs-send-ready*, docs-templates-ready* | A+D | Send schema either accepts template+variables fields or not; template feature surface captured separately if present | NOW | |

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
| A3.2 | P0-B docs/SMTP* | docs-smtp-ready* | A+D | SMTP docs state host, port(s), and TLS requirement verbatim, or no such page exists | NOW | PARTIAL (p0a-run3/home-ready DOM SMTP snippets): smtp.resend.com port 587, username resend, use_tls True / MAIL_ENCRYPTION tls; SMTP docs page uncaptured |
| A3.3 | P1 smtp-creds* | p1-smtp-creds-ready | A+D+SS | SMTP credential UI/docs: username shape, show-once password warning copy, revoke flow (value issuance needs a create go-ahead) | P1 | |

### E-A4. Sending domains and DNS

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| A4.1 | P1 domains | p1-domains-ready | A+D+SS | Domains list/detail shows a region label per domain, or no region concept is presented | P1 | |
| A4.2 | P1 domains | p1-domains-ready | A+D, SS | Full domain status vocabulary and badge labels (pending/verified/failed or other set) | P1 | |
| A4.3 | P1 domain detail* | p1-domain-detail-ready | A+D+SS | Domain detail presents per-check DNS states with exact record types, hosts, and values for SPF/DKIM/DMARC | P1 | |
| A4.4 | P1 domain add/detail* | p1-domain-add-ready, p1-domain-detail-ready | A+D+SS | Guided verification steps with records issued and a verify action; suppression sub-check sits on P1 suppressions (A5.3) | P1 | |
| A4.5 | P0-B docs/domains* | docs-domains-ready* | A+D | Docs state DKIM signing behaviour per surface (API vs SMTP vs broadcasts); per-domain detail is a P1 residual | NOW | |
| A4.6 | P1 domain detail* | p1-domain-detail-ready | A+D | Domain DNS instructions give the exact SPF include value issued for a test domain | P1 | |
| A4.7 | P1 domain detail* | p1-domain-detail-ready | A+D | Instructions either issue a DMARC record to add or only recommend one; capture the verbatim guidance | P1 | |
| A4.8 | P1 domain add* | p1-domain-add-ready | A+D+SS | Add-domain flow step labels/counts and any time-to-verify claim copy (form opened only, no submit under read-only P1) | P1 | |
| A4.9 | P0-B docs/domains* | docs-domains-ready* | A+D, NET | Domains API reference shows a list endpoint and its response fields, if published; dashboard field set is a P1 residual | NOW | |
| A4.10 | P0-B docs/send, docs/domains* | docs-send-ready*, docs-domains-ready* | A+D | Docs state unverified-domain sending rules and any test/onboarding sender limits verbatim | NOW | |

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
| A6.1 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Webhooks docs list the full subscribable event-type set verbatim (incl. clicked/delayed/failed if present) | NOW | |
| A6.2 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Sample webhook payload captured with every field name verbatim | NOW | |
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
| A10.1 | cc/bcc/replyTo fields | P0-B docs/send | docs-send-ready* | A+D | Send schema field list includes or omits cc, bcc, replyTo | NOW | |
| A10.2 | attachments | P0-B docs/send | docs-send-ready* | A+D | Send schema/docs state attachment support and any size limit, or omit it | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Attachments guide): size limit uncaptured |
| A10.3 | custom headers/tags | P0-B docs/send | docs-send-ready* | A+D | Send schema includes or omits headers/tags fields | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Custom Headers and Tags guides): schema fields uncaptured |
| A10.4 | scheduled send (scheduledAt) | P0-B docs/send | docs-send-ready* | A+D | Send schema includes or omits a scheduling field | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Schedule Email guide; p0a-run3/pricing-ready row Schedule emails): field name uncaptured |
| A10.5 | batch sending | P0-B docs/send, docs index* | docs-send-ready*, docs-home-ready* | A+D, NET | Docs/API reference shows a batch endpoint or product surface, or records its absence | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav lists Batch Sending guide; p0a-run3/pricing-ready row Batch sending): endpoint uncaptured |
| A10.6 | receiving / inbound | P0-B docs index* | docs-home-ready* | A+D | Docs nav/index shows a receiving/inbound product or records its absence | NOW | PRESENT-NOT-CLAIMED (p0b-run2/send-ready nav Receiving section and Inboxes; p0a-run3/pricing-ready row Inbound emails) |
| A10.7 | webhook signing verification | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Webhooks docs describe payload signing and how receivers verify it, or omit it | NOW | PRESENT-NOT-CLAIMED (p0a-run3/pricing-ready row Signed webhook endpoints): verification method uncaptured |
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
| B1.10 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D, NET | Authoritative subscribable event list from docs, resolving the A6.1/B1.3/B1.10 three-way prototype conflict; dashboard subscription UI is the P1 residual | NOW | |
| B1.11 | P1 suppressions* | p1-suppressions-ready | A+D+SS | Suppression reasons presented and whether any policy-version concept is customer-visible | P1 | |
| B1.12 | P1 usage* | p1-usage-ready | A+D+SS | Usage page: period label, quota display, billable-recipient definition (per recipient vs per email) | P1 | |
| B1.13 | P1 settings*; P0-B docs/auth* | p1-settings-ready, docs-auth-ready* | A+D+SS | Org/project/role names and switcher presence in dashboard; docs sub-check: no tenant headers in API auth docs (Bearer key carries tenancy) | P1 | |

### E-B2. Email sending API

| # | Flow/page | step_id | Artifacts | Expected observation | Category | Verdict |
|---|---|---|---|---|---|---|
| B2.1 | P0-B docs/send | docs-send-ready* | A+D | Field-limit numbers verbatim (recipient count, subject length, body size, html/text required-ness) | NOW | |
| B2.2 | P0-B docs/send | docs-send-ready* | A+D | Complete accepted send-field list; any Resend field absent from the prototype closed list recorded as a gap | NOW | |
| B2.3 | P0-B docs/send | docs-send-ready* | A+D | Docs state unverified-sender behaviour and error code/shape (live 403 probe needs a send go-ahead, F) | NOW | |
| B2.4 | P0-B docs/send | docs-send-ready* | A+D | Docs state idempotency support: header name, replay status code, retention window if given | NOW | |
| B2.5 | P0-B docs/send* | docs-send-ready* | A+D | Docs state suppressed-recipient behaviour (error vs silent drop); dashboard suppression surface is the P1 residual (B1.11/B6.2) | NOW | |
| B2.6 | P0-B docs/send* | docs-send-ready* | A+D | Test-mode local-part names verbatim, including whether a deferred simulation exists (cf. A5.2) | NOW | PARTIAL (p0b-run2/send-ready): same test-address evidence as A5.2; no deferred simulation on captured page |
| B2.7 | P1 email detail* | p1-email-detail-ready | A+D+SS | Timeline label sequence on a sent message (queued, accepted, terminal outcome or actual labels/order) | P1 | |
| B2.8 | P1 emails*; P0-B docs/send | p1-emails-ready, docs-send-ready* | A+D+SS, NET | Filter/search behaviour in dashboard emails (status filter, id/subject/recipient search); docs list-endpoint params are a NOW sub-check | P1 | |
| B2.9 | P0-B docs/send | docs-send-ready* | A+D, NET | Retrieve-single-email endpoint existence and response shape in docs | NOW | |
| B2.10 | P0-B docs/errors* | docs-errors-ready* | A+D | Error envelope format verbatim (error/details fields or actual shape) | NOW | |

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
| B5.2 | P0-B docs/webhooks* | docs-webhooks-ready* | A+D | Docs state any webhook URL restrictions/validation copy; form-level validation is a P1 residual on the create form | NOW | |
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
