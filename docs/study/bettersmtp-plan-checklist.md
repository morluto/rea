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
| A1.1 | Send one email via `POST /v1/emails` with `from`, `to[]`, `subject`, `html` | `src/client/data.ts@2912:23-37` (Transactional API snippet to `https://api.betteremail.app/v1/emails`) | API docs / dashboard "send email" docs: endpoint, method, required fields; capture request example verbatim | |
| A1.2 | `from` is a display-name + address string (`"Better Email <hello@betteremail.app>"`) | `data.ts@2912:32`; also `:7` | Docs: `from` format accepted; whether display name is supported | |
| A1.3 | `to` accepts an array of addresses | `data.ts@2912:33` (`["delivered@betteremail.app"]`); server accepts single string only (`src/server/index.ts@2912:108`) | Docs: `to` single vs array; max recipients per send | |
| A1.4 | Send returns an id + the message record, HTTP 201 | `server/index.ts@2912:138` (`{id, data: record}, 201`); id shape `be_<8 hex>` `:114` | Docs/example response: status code, response fields (`id`?), envelope shape | |
| A1.5 | Invalid recipient is rejected synchronously, HTTP 400 with `error` | `server/index.ts@2912:108-110`; test `tests/server.test.ts@2912:31-38` | Docs: validation errors / error envelope; capture one real 4xx body if session allows | |
| A1.6 | `subject` and `from` have server defaults when omitted | `server/index.ts@2912:111-112` | Docs: are `from`/`subject` required? (Defaults are prototype-only behaviour — likely REFUTED) | |
| A1.7 | List sent emails: `GET /api/emails` → `{data: [...]}` | `server/index.ts@2912:104`; client fetch `src/client/App.tsx@2912:77-81` | Dashboard Emails/logs page + API docs: list endpoint, pagination/filter params | |
| A1.8 | Email record fields: `id, from, to, subject, status, createdAt, latencyMs` | `server/index.ts@2912:5-13`; rendered in log `App.tsx@2912:506-517` | Email detail view: which fields exist (timestamps, latency?); capture field labels verbatim | |
| A1.9 | Send is near-real-time (latency 90–180 ms claimed by mock) | `server/index.ts@2912:124` (`90 + random*90`) | Docs/marketing latency claims; any published performance numbers. Treat ms values as mock, capture only if Resend publishes its own | |
| A1.10 | Template send by name + variables: `POST /v1/emails {template, variables}` | `data.ts@2912:93-97` (Order Receipt template code) | Docs: does the send API accept `template`/`variables`, or are templates a separate product? Capture template feature surface | |

### A2. Auth and credentials

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A2.1 | API auth is `Authorization: Bearer <key>` | `data.ts@2912:28` (`Bearer ${BETTER_EMAIL_KEY}`) | API docs auth section: header name/scheme verbatim; capture key format shown in dashboard (redacted) | |
| A2.2 | One env-var style key per workspace/app (`BETTER_EMAIL_KEY`) | `data.ts@2912:28` | Dashboard API-keys page: how many keys, naming, env-var guidance in docs snippets | |
| A2.3 | API key management UI exists (create/list/revoke, show-once secret) | **Not present at 2912** — no key UI or endpoint in `server/index.ts@2912` (full route list `:95-168`); only the Bearer snippet. Present later, see B2.x | Dashboard API Keys page: create flow, show-once behaviour, prefix display, revoke/delete, scopes if any. Absence at 2912 = capture gap to fill | |
| A2.4 | Login / "Start free" entry points in nav | `App.tsx@2912:135-136`, `:571-573` | Landing page nav: exact CTA labels and auth entry (capture header + hero) | |

### A3. SMTP relay

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A3.1 | SMTP submission exists alongside HTTP API | `data.ts@2912:118-121` (PLATFORM_PILLARS "Transactional API & SMTP"); snippet tabs `App.tsx@2912:199-222` | Docs: is there an SMTP relay product? Capture SMTP docs page or its absence in nav/docs index | |
| A3.2 | SMTP host `smtp.betteremail.app`, port 587, STARTTLS required | `data.ts@2912:41-42` | SMTP docs: host, port(s), TLS requirement verbatim | |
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
| A5.2 | Test-mode addresses simulate outcomes: `bounced@…` → bounced, `complained@…` → complained, anything else → delivered | `server/index.ts@2912:84-89`; UI chips `App.tsx@2912:265-280`; test `tests/server.test.ts@2912:12-29` | Docs: does Resend have test/sandbox addresses or a test mode? Capture names verbatim if present, else record absence | |
| A5.3 | Bounce/complaint suppression: simulated outcomes preview "bounce suppression and complaint tracking" | `App.tsx@2912:260-263` | Docs/dashboard: suppression list behaviour, automatic suppression on hard bounce/complaint | |
| A5.4 | Delivery outcome is visible immediately in a live activity log | `App.tsx@2912:243-251`, log `:488-520` | Dashboard emails/log view: refresh behaviour, per-message status display | |

### A6. Webhooks, events, analytics

| # | Claim | Prototype evidence | Capture on resend.com | Verdict |
|---|---|---|---|---|
| A6.1 | Webhook event types: `email.sent`, `email.delivered`, `email.bounced`, `email.complained`, `email.opened` | `server/index.ts@2912:15-21` | Webhooks docs/page: full event-type list verbatim (incl. any `email.clicked`, delivery-delayed, failed) | |
| A6.2 | Webhook payload carries `id, type, emailId, to, timestamp` | `server/index.ts@2912:15-21`; seed events `:54-76` | Webhooks docs: sample payload capture — every field name verbatim | |
| A6.3 | Events fire in real time on send ("streams to your CRM or webhooks") | `App.tsx@2912:305-308`; created synchronously in `server/index.ts@2912:128-136` | Docs: delivery guarantees/timing language; webhook retry policy if published | |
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
| A8.1 | "Start free" / "Start free" CTA (free tier exists) | `App.tsx@2912:136`, `:571-573` | Pricing page: free tier existence, limits, price points — capture every number verbatim | |
| A8.2 | No pricing numbers at 2912 (no $/mo, quotas, or plan names in prototype) | Full-tree grep @2912: only `$49.00` order total `data.ts@2912:91,97` | Pricing page capture fills this: plans, included emails, overage, per-plan limits | |
| A8.3 | No rate/size/recipient limits at 2912 | Prototype server imposes none (`server/index.ts@2912:106-139` validates only recipient syntax) | Docs/pricing: API rate limits, max recipients, attachment/size limits — capture all numbers | |
| A8.4 | Dashboard nav: Campaigns & API, Automations, Templates, Platform, Analytics | `App.tsx@2912:127-133` | Landing/app nav: exact section names (marketing nav vs app sidebar — capture both if session allows) | |
| A8.5 | Footer status pill "All systems operational" | `App.tsx@2912:65`, `:585-588`; health `:83` | Status page link/labels in Resend footer/nav | |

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
| B2.6 | Test-mode local-parts: `bounced/complained/deferred@…` force those outcomes, else delivered | `emails.ts:20-28` | Test-mode capture as A5.2, plus check for a `deferred` simulation | |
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


