# REA browser capture plan for resend.com (B3, prep only)

Owner: Builder 3 (task #163, Goal #16 milestone 2 prep). This turn is prep
only: no capture is run until B1 reports the local CLI build verified.
Source checkout: morluto/rea at d8508e1f3a (`rea-agents` 7.1.0, bin
`scripts/rea.mjs`). Contracts cited: `docs/guides/web/browser-scenario-contract.md`,
`docs/guides/web/browser-observation.md`, `docs/getting-started/cli.md`,
`src/domain/browserScenarioValues.ts`, `src/cli/browserScenarioCommands.ts`.

## 1. Exact commands (verified from source; `--help` re-check after B1 build)

REA does not install a browser and does not start target servers. Launch mode
needs a caller-selected, already-installed Chromium-family executable
(absolute `executable_path`). Connect mode needs your own browser already
running with a loopback CDP endpoint.

Prerequisites B1 must confirm first (see Hand-off):

```bash
node --version   # must satisfy engines: ^22.23.4 || ^24.22.1 || >=26.12.1
which chromium google-chrome chromium-browser
```

Observed on this host during prep: `node scripts/rea.mjs capture-browser-scenario --help`
fails with `REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), 26.12.1+;
this process runs Node.js 24.14.0`. Fix the Node version before any run; do
not work around the gate. In a root/container host without a Chromium sandbox,
set `REA_BROWSER_NO_SANDBOX=true` for the REA process only.

Once B1 verifies the local build, use the local entry point from the
checkout root (replace `rea` with `node scripts/rea.mjs` if `rea` is not on
PATH; both are the same bin):

```bash
# 1) Validate only. No browser discovery/launch/navigation, reads no secret
#    env values. Valid => {"valid":true,"actions":<n>,"secrets":<n>}, exit 0.
rea validate-browser-scenario ./scenarios/resend-public.json --json

# 2) Capture, complete Evidence inline to a file (preferred for resend.com;
#    pages are large). INPUT_JSON may be a file path, inline JSON, or "-".
rea capture-browser-scenario ./scenarios/resend-public.json --json > /absolute/evidence/resend-public.json

# 2b) Large-capture form: retain complete Evidence in a bundle, print summary.
rea capture-browser-scenario ./scenarios/resend-public.json --detail summary --evidence_output /absolute/evidence/resend-public-full.json --json

# 3) Inspect the saved Evidence (never replays actions; see section 5).
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/absolute/evidence/resend-public-full.json"},"view":{"kind":"summary"}}' --json

# 4) Export captured JS bundles from a scenario capture for offline reading.
rea export-web-scripts /absolute/evidence/resend-public.json /absolute/evidence/exported-scripts --json

# 5) Re-run comparison (same step_ids required; see section 5).
rea compare-web-captures /absolute/evidence/resend-public-run1.json /absolute/evidence/resend-public-run2.json --json
```

Confirm flag spellings with `rea capture-browser-scenario --help` once the
build runs (kebab-case; old `--max_entries` style still works elsewhere).
There is no `--command-timeout-ms` CLI flag: set `command_timeout_ms`
(default 20000) inside the scenario JSON. It bounds launch/connect, target
lookup, environment/storage CDP commands, and the initial `start_url`
navigation to `load`; it does not change per-action `timeout_ms`.

Passive alternative (attach to a browser you drive yourself; useful for the
login wall and any bot check, section 6). Start Chrome yourself with
`--remote-debugging-port=9222`, open the page manually, then:

```bash
rea list-browser-targets http://127.0.0.1:9222 --json
rea inspect-web-page http://127.0.0.1:9222 TARGET_ID --observation-ms 1000 \
  --include-accessibility-text --include-script-sources \
  --include-storage-keys --include-storage-fingerprints --json
rea analyze-web-bundle http://127.0.0.1:9222 TARGET_ID --json
rea capture-web-screenshot http://127.0.0.1:9222 TARGET_ID --json
rea observe-web-session http://127.0.0.1:9222 TARGET_ID --observation-ms 10000 --json
```

`TARGET_ID` comes from `list-browser-targets`. Connect/scenario `connect`
mode accepts only an explicit-port loopback endpoint
(`http://127.0.0.1:9222` or `ws://127.0.0.1:9222/devtools/browser/<id>`) and
only disconnects afterwards; it never closes your browser.

## 2. Scenario shape (the only input capture accepts)

Top level: `browser`, `start_url`, `actions` (at least one), plus optional
`secrets`, `storage`, `environment`, `command_timeout_ms`, `capture`.
Unknown fields, duplicate `step_id`s, and undeclared secret references fail
validation. Raw URL userinfo credentials are rejected. Defaults:
`headless: true`, viewport 1280x720, locale `en-US`, timezone `UTC`,
`service_workers: "block"`, empty storage, capture `at_end: ["url"]` only.

Actions (fixed vocabulary, `src/domain/browserScenarioValues.ts`):
`goto {destination, wait_until: commit|domcontentloaded|load}`,
`click {locator}`, `fill {locator, value}`, `press {locator, key}`,
`select_option`, `check`/`uncheck`, `wait_for {locator, state: attached|detached|visible|hidden}`,
`request {method, path, json?, headers?, expected_status?, save?}`,
`wait_for_timeout {duration_ms}`. Every action takes optional `timeout_ms`
(1..2147483647; omitted = wait until done/cancelled).

Locators: `{kind:"css", selector}`, `{kind:"test_id", value}`, or
`{kind:"role", role, name}` where `name` is the element's exact full
accessible name (a partial name does not match; copy it from accessibility
evidence, section 5). There is no hover, drag, or type-per-keyaction.

Captures: `capture.after_each_step` and/or `capture.at_end` list any of
`screenshot | dom | accessibility | url | history | storage` (storage is
never implicit). `capture.events` lists any of
`console | page-errors | network | websockets | frames | workers | popups | downloads`.
`capture.network {request_body, response_body, header_values}` (all default
false; selecting any content also enables network metadata).
`capture.limits` defaults: 10000 events, 1024 network transactions,
64 KiB body bytes per transaction phase, 1 MiB body-allocation, 1 MiB
retained headers, 1 MiB network metadata. Resend JS bundles will exceed the
64 KiB body default: raise `limits.max_network_body_bytes` (exact key per
`--help`/schema at run time) and `limits.max_network_transactions` for the
public runs, or split flows into several scenarios. Omitted/truncated
content is reported explicitly (`body-size-limit` etc.), never silently.

Secrets: declare `{secret_id, environment_variable}` and reference
`{source:"secret", secret_id}`; capture fails before browser launch if the
env var is unset (empty string counts as set). Declared secrets and
`Authorization`/`Cookie` header values are auto-redacted in Evidence.
Never commit scenario JSON containing literal credentials, and keep
Evidence files outside the repo (they can contain page content).

`request` steps run via the page's own `fetch`, same-origin as `start_url`
only, follow no redirects, and `expected_status` cannot name 3xx. Use them
only for read-only GETs in this plan unless Pete approves writes against a
test account. `click`/`press` can `save_response {method, path, save}` to
capture a returned id as `{saved:name}` for later steps.

## 3. Pages and flows to visit on resend.com

Run P0 first (public, no login, no secrets). One scenario per flow keeps
failures attributable; give every step a stable `step_id` (comparison
aligns by exact `step_id`, so keep them identical across re-runs).

P0-A Marketing + pricing (origin `https://resend.com`):
`start_url https://resend.com/` -> `wait_for` main heading visible ->
`goto https://resend.com/pricing` (`wait_until: load`) -> `wait_for` ->
settle. Artifacts: `after_each_step: [dom, accessibility, screenshot, url]`,
events `[console, page-errors, network]`, network response bodies on.

P0-B Public docs / API reference (same origin; confirm exact paths from
P0-A link evidence, do not guess redirects): `start_url` = docs home ->
`goto` the getting-started/send-email page -> `goto` the API keys or domains
reference page -> `wait_for` heading. Same artifacts as P0-A. This is the
primary source for B2 claims about endpoints, methods, and payloads.

P0-C Login-wall probe (stop at the wall): `goto` the login URL linked from
the header (capture its exact href/redirect chain in P0-A first) ->
`wait_for` login form visible -> STOP. Artifacts:
`[dom, accessibility, screenshot, url]`, events
`[console, page-errors, network, popups]`. Record only: form fields,
OAuth/SSO buttons, bot-check widgets, error text. Do NOT fill credentials,
do NOT submit, do NOT create an account in P0.

P1 Authenticated, read-only (only after Pete provides a disposable test
account; separate scenario file, never committed): `start_url` = dashboard
origin as observed from P0-C's final URL. Seed via `secrets` env vars
(`RESEND_TEST_EMAIL`, `RESEND_TEST_PASSWORD`) with `fill` steps, or via
`storage.cookies` if Pete exports a session cookie instead; prefer whichever
P0-C/P1 reconnaissance shows is supported. Visit in order: emails list,
domains list, API keys list (key names/metadata only; do not reveal/copy
secrets), account/settings page. Read-only `request` GET steps only, after
noting the exact API paths from network events. No send/create/delete/
rotate actions without Pete's explicit go-ahead in that turn.

P2 JS bundle inventory (from P0/P1 Evidence, offline): run
`export-web-scripts` on the capture JSON, then read bundles locally;
cross-check chunk/route/endpoint candidates with `analyze-web-bundle`
(passive mode) where available. Note: scenario response bodies are
Playwright `Response.body()` bytes, not compressed wire bytes.

Example P0-A scenario (adapt selectors from first-run accessibility
evidence; `role` names must be exact):

```json
{
  "browser": {
    "mode": "launch",
    "executable_path": "/absolute/path/to/chromium"
  },
  "start_url": { "url": "https://resend.com/" },
  "actions": [
    {
      "step_id": "home-ready",
      "action": "wait_for",
      "locator": {
        "kind": "role",
        "role": "heading",
        "name": "PLACEHOLDER_FROM_RUN1"
      },
      "state": "visible",
      "timeout_ms": 15000
    },
    {
      "step_id": "goto-pricing",
      "action": "goto",
      "destination": { "url": "https://resend.com/pricing" },
      "wait_until": "load",
      "timeout_ms": 20000
    },
    {
      "step_id": "pricing-ready",
      "action": "wait_for",
      "locator": { "kind": "css", "selector": "main" },
      "state": "visible",
      "timeout_ms": 15000
    }
  ],
  "capture": {
    "after_each_step": ["dom", "accessibility", "screenshot", "url"],
    "at_end": ["dom", "accessibility", "screenshot", "url"],
    "events": ["console", "page-errors", "network"],
    "network": {
      "request_body": true,
      "response_body": true,
      "header_values": true
    }
  }
}
```

## 4. Evidence artifacts to collect

Per run, keep: complete Evidence JSON (section 1, command 2/2b), the exact
scenario JSON used, `validate-browser-scenario` output, exit code, REA/Node/
browser versions, and the exported-scripts directory (P2). Inside Evidence,
collect deliberately: `dom` + `accessibility` (rendered text/structure;
accessibility is the compact readable form and the source of exact `role`
names), `screenshot` (layout proof; withheld automatically once secret
values are known, by design), `url` per step (final/redirect truth),
`network` events + bodies + header values (endpoint/method/status/payload
shape; credential headers are null/redacted), `console` + `page-errors`
(app errors during capture), and `storage` only when the flow's question
is session state (P1). `history` only if navigation order is disputed.
Treat `not_requested` as "not looked", and `url`-only `complete` as unable
to prove rendered content (contract guide: add the artifact, re-run).
State capture gaps (`limitations`, omissions) block equality claims;
`compare-web-captures` reports changed/unchanged/unknown per aligned step.

## 5. How to inspect that evidence

```bash
# Summary: per-step status/error/url, captured vs missing sections, counts.
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/absolute/evidence/resend-public-full.json"},"view":{"kind":"summary"}}' --json

# One step's artifacts (step_indices are 0-based; scenario_start is index 0).
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/absolute/evidence/resend-public-full.json"},"view":{"kind":"browser-scenario","collection":"steps","step_indices":[2],"artifacts":["accessibility","dom"],"offset":0,"limit":1}}' --json

# Network transactions for a step; add "event_kinds":["network-content"] for bodies/headers.
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/absolute/evidence/resend-public-full.json"},"view":{"kind":"browser-scenario","collection":"transactions","step_indices":[2],"limit":20}}' --json

# Paged large text (accessibility/dom; UTF-16 code-unit offsets).
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/absolute/evidence/resend-public-full.json"},"view":{"kind":"browser-scenario","collection":"text","step_index":2,"artifact":"accessibility","offset":0,"limit":2048}}' --json
```

Plain `jq` on the saved JSON also works for headers: `.normalized_result`
holds steps/events/transactions; check each step's `completeness` and the
capture `limitations` before quoting any page text as fact.

## 6. Known limits and blockers

- Builds first: Node gate above; no Chromium installed by REA (supply
  `executable_path`); abrupt kill (SIGKILL/process-tree kill) can strand
  the temporary launch profile, which later runs do not reclaim. Use
  SIGINT/SIGTERM for graceful cancel.
- Login walls: P0 stops at the wall by design. Email verification links,
  captcha/2FA, SSO redirects, and popup OAuth are not automatable here;
  popups lose early frame/worker/websocket events and mark coverage
  incomplete. P1 needs Pete's test account or exported session (above).
- Bot checks: resend.com may present Cloudflare/Turnstile or similar to
  headless Chromium. If P0 returns a challenge page, do not retry harder:
  switch to `connect` mode against Pete's headed, manually verified
  browser (or passive `inspect-web-page`/`observe-web-session` while Pete
  drives), and record the challenge as a finding. REA has no bypass.
- Rendering races: `click` returns before async renders finish. Always
  follow interactions with a page-specific `wait_for` ready marker (never
  just a fixed timeout or an already-visible container).
- Origin anchoring: `request` steps and `save_response` paths bind to the
  `start_url` origin. Cross-origin flows (e.g. marketing origin -> app
  origin) need separate scenarios with their own `start_url`. `goto` may
  cross origins; each new origin's storage seeds apply on first visit.
- Service workers are blocked by default and any controlling worker
  rejects the capture (artifacts kept in diagnostics, completion not
  compliant). Set `environment.service_workers: "allow"` only if a page
  demonstrably requires it; `request` steps are refused on worker-controlled
  pages either way.
- Size ceilings: large bundles/pages hit event/transaction/body limits
  (section 2). Raise `capture.limits`, prefer `--detail summary`
  - `--evidence_output`, and split scenarios per page/flow.
- Cookie/consent banners can intercept clicks and pollute DOM text:
  dismiss via a real `click` step only after run 1 shows the exact control;
  otherwise note it in limitations and scope selectors to `main`.

## 7. Hand-off points (B1 and B2 plug in here)

From B1 (build), required before any run: (a) Node satisfying `engines`;
(b) the exact local invocation (`rea` on PATH or `node scripts/rea.mjs`)
plus build/install commands used; (c) a verified smoke:
`validate-browser-scenario` on section 3's P0-A JSON returns
`{"valid":true,...}` and one minimal launch capture against a local page
returns Evidence with `url` captured; (d) the absolute Chromium
`executable_path` on this host. B1 does not run resend.com itself.

From B2 (claim matrix, `docs/study/bettersmtp-plan-checklist.md`): one row
per Resend claim in bettersmtp PR #1. Mapping rule: each B2 claim gets
columns `flow/page (section 3) | step_id | artifact(s) (section 4) |
expected observation | verdict`. P0-A/P0-B answer public marketing/docs
claims today; P0-C answers login/auth claims only up to the wall; dashboard
claims stay `blocked: awaiting P1 test account` until Pete approves P1.
Capture outputs (section 4 file set) are the evidence B2 cites; rerun
diffs use `compare-web-captures` with identical `step_id`s and identical
`capture.events`/network selections (different selections compare as
unknown by design).

Freeze rule: after a run is sent for review, freeze that branch and report
the exact head SHA; Evidence files themselves stay outside git.
