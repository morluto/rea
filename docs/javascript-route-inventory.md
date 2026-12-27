# Static JavaScript route inventory

`analyze_javascript_application` and `analyze_web_bundle` retain a shared
`route_inventory` alongside their existing graph and endpoint observations.
The inventory answers which route patterns the supplied code suggests, where
each pattern came from, and which parts remain unknown. It never requests a
route, executes scripts, expands a sitemap, or establishes reachability.

Select a compact view in either MCP analysis call:

```json
{
  "detail": "summary",
  "view": {
    "kind": "javascript-routes",
    "collection": "routes",
    "where": { "path_prefix": "/reports" },
    "fields": ["path", "classification", "confidence"],
    "limit": 20
  }
}
```

Keep the original analysis inputs in that call. On the CLI, pass only the
inner `view` object to `--view` and set `--detail` separately. For example:

```sh
rea analyze-javascript-application ./app --detail summary --evidence_output routes.json \
  --view '{"kind":"javascript-routes","collection":"routes","where":{"path_prefix":"/reports"},"fields":["path","classification","confidence"],"limit":20}' --json
```

The CLI reply lists the selected routes in `summary.normalized_result.items`.
Its `summary.normalized_result.parent_evidence_id` identifies the complete
record in `routes.json`. Choose a new filename for each export. To get a
general summary from either tool, request summary detail and omit the view.

On MCP, use the returned `normalized_result.parent_evidence_id` with
`inspect_analysis_view` on the same connection. The CLI's exported bundle can be
reopened with `inspect-evidence-bundle`. Its `records` contain the complete
Evidence. This command requires an absolute path even when the export used
`--evidence_output routes.json`. Passing `{"path":"routes.json"}` returns
`invalid_request`. If you saved the CLI reply as `reply.json`, use the
absolute path in the receipt.

```sh
rea inspect-evidence-bundle "$(jq -c '{path: .evidence_bundle.path}' reply.json)" --json
```

For a selected page, the CLI's `inspect-analysis-view` accepts the relative
path `routes.json` from the export directory. Its `evidence-file` source accepts either
one Evidence record or an exported bundle with the selected `evidence_id`.
Views read retained or exported Evidence. A parent without `route_inventory`
has unmeasured routes.

## Select a route and its descendants

The `path_prefix` in the example above also matches `/reports-old`.
To restrict the results to `/reports` and paths below it, query the
saved bundle twice. Use `{"paths":["/reports"]}` for the route itself
and `{"path_prefix":"/reports/"}` for its descendants.

For example, replace `PARENT_ID` with the parent Evidence ID from the
summary to list just the descendants.

```sh
rea inspect-analysis-view '{
  "source": {"kind":"evidence-file","path":"routes.json","evidence_id":"PARENT_ID"},
  "view": {"kind":"javascript-routes","collection":"routes",
           "where":{"path_prefix":"/reports/"},"fields":["path"]}
}' --json
```

If the returned paths include `/reports/:id`, use that exact pattern
in `where.paths` to retrieve it again. A filter for `/reports/42` can
return no rows even when the parameterized route is present.

## Delivery when detail is omitted

Both tools return complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
Above the budget, they can return a summary with the full size and budget in
`delivery`. Follow `delivery.next` when present to page the retained record
without rerunning analysis.

If the CLI reports `delivery.retained: "not-retained"`,
`delivery.rerun.retained` gives the arguments to rerun and save the report.
`delivery.rerun.complete` gives the arguments to rerun and print it inline.
MCP servers need Evidence retention and `inspect_analysis_view` to return a
budgeted summary. Without either, they deliver complete Evidence subject to
transport limits.

Use `detail: "complete"` (CLI `--detail complete`) to request full inline
delivery. For explicit CLI summary delivery, keep `--evidence_output` to save
the complete bundle before exit.

## Page captured endpoint observations and inferences

For `analyze_web_bundle`, select `detail: "summary"` and
`view: {kind: "web-bundle", collection: "endpoints", limit: 32}`. The CLI
accepts the same JSON through `--view`, with `--detail summary` and
`--evidence_output bundle.json`. Query the returned parent with
`inspect_analysis_view` to read `endpoints`, `inferences`, or `summary` without
recapturing the page or repeating JavaScript analysis.

Both row collections accept exact `indices`, `values`, `script_keys`, `fields`,
`offset`, and `limit`; endpoints also accept `mechanisms`, and inferences accept
`kinds`. Filters combine with AND, and an explicit empty selector matches no
rows. Every row retains its `source_index` in the original collection, including
when other fields are omitted. This identity is scoped to the parent Evidence
and collection. Original ordering is preserved. Endpoints are deduplicated
across scripts by value and mechanism: the retained row keeps the first
occurrence's `location`, and `occurrences` and `script_keys` record how many
scripts contained the same finding and which ones; request endpoint
`location` or inference `basis` for source details.

Follow `coverage.next_offset` until `coverage.exhausted`; those fields describe
the selected rows, independently of producer `completeness`. Each response also
preserves structured `source_unknowns`, including `affected_script_keys`, so a
filtered or value-only page cannot hide a source gap. The summary's
`limitation_count` counts distinct parent and report limitations before display
bounding. An `endpoint_candidate` remains an inference, with its original
confidence and basis, and does not prove a backend endpoint or reachability.

Pages obey the shared 1 MiB projection budget; MCP transport applies its own
wire-size guard. A byte-limited page returns a continuation; an indivisible
oversized record or metadata returns a typed resource error. Select fewer
fields or retrieve the complete retained parent through `get_evidence_bundle`
(`detail: "records"` with its `evidence_id`), `export_evidence_bundle`, or the
CLI's exported bundle. Full Evidence is never
silently truncated.

Collections are `summary`, `routes`, `occurrences`, `sources`, and `unknowns`.
All row collections support exact batch `where.ids`, field selection, `offset`,
and `limit`. An explicit empty filter array matches nothing. Routes also support
exact `paths`, literal `path_prefix`, `classifications`, `mechanisms`, and
`min_confidence`; occurrences support `route_ids`, `source_ids`, and `mechanisms`;
sources support `keys` and `statuses`; unknowns support `source_ids` and `kinds`.
Follow `coverage.next_offset` until `coverage.exhausted`; a page may stop early
at the 1 MiB serialized view budget. Oversized indivisible facts return a
resource error carrying the retained parent Evidence ID.

Pattern IDs bind the exact path. Source IDs bind the source key, path, original
URL, content digest, container digest, and any retained Next source applicability
context (including the owning package digest). Occurrences identify a detector mechanism at a source location; one location
may support multiple mechanisms. `source_count` counts distinct sources. Lookup IDs use 128 bits of SHA-256;
full content and inventory digests remain SHA-256. Field selection always keeps
row identity and necessary provenance. The page's deduplicated `sources` table
contains the source descriptors referenced by returned rows. Retrieve all
occurrences by route ID when independent supporting evidence matters. Source
ranges use one-based lines and zero-based UTF-16 columns with exclusive ends;
filename-only discoveries have no invented AST range.

The shared parser handles literal router calls, nested route objects, typed
`_$` trees with explicitly inferred property-name fallbacks, Next App Router
page paths, Expo Router `require.context` keys, and navigation targets. It
follows stable lexical bindings and keeps unresolved parents, mutations,
spreads, and dynamic fields explicit.
Index-route flags use the same value-at-read boundary as path fields: erased
type wrappers and initialized stable boolean aliases preserve `true`/`false`;
uninitialized or unresolved flags retain an interpretation unknown instead of
silently disappearing.
A selected route-builder root owns its configuration even when mutation prevents
trusting its value. Ordinary wrapper keys do not become route ancestors. Missing
outer ancestors of unbound typed subtrees remain unknown rather than invented.
Generic Next runtime path constants require a top-level application segment
supported by structural or navigation candidates across the supplied sources.
This limits framework filesystem noise, while leaving unsupported candidates
unknown. The parser shares the existing AST traversal and lexical index.

Literal fragments of computed expressions, module references, and page-shaped
paths owned by Next interpretation do not also become generic route constants.
Selected getter results retain the shared semantic owner's allocation identity;
finite selections can claim their query data, while widened or cyclic selections
keep an unknown in the interpretation that requested them.

Next page conversion receives an explicit source context. For local source files,
the shared JSON owner first establishes a declared `next` dependency in the
nearest owning package. Inventoried directories then select that package's `app`
before `src/app`, following Next's [root selection](https://github.com/vercel/next.js/blob/v16.4.2/packages/next/src/lib/find-pages-dir.ts).
Only files beneath the selected directory supply source-page support. Default
`.next/static/chunks/app` output receives a separate compiled-directory context
from the same package owner; custom build directories remain unmodeled. Pages Router
files, unrelated components, and nested packages do not inherit that root merely
because their paths contain `app`. Missing package/framework evidence remains an
interpretation unknown for page-shaped source paths. Each page-shaped source retains its
`next_app_context` and package identity so this derivation remains inspectable.

Captured script URLs use the `/_next/static/chunks/app/` asset boundary, independently
of local package evidence. Source literals use recognized Next runtime context;
imports, exports, and direct call arguments do not themselves declare pages.
The parser completes its runtime-marker scan before interpreting retained module
literals, so marker placement does not change the result. A matching filename
suffix alone cannot establish App Router ownership.

[Next dynamic segments](https://nextjs.org/docs/app/api-reference/file-conventions/dynamic-routes)
map to `:id`, `:slug+`, or `:slug*`; groups and parallel slots do not contribute
URL segments. Intercepted routes remain unresolved. A prefix before `/_next/`
is an **inferred** routing base: [assetPrefix](https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix)
can differ from the routing base. Every affected occurrence keeps
`unprefixed_path`, `inferred_base_path`, and low confidence. `system` classification
is explicitly a path-name heuristic; `page` uses page-file or structured/typed configuration support. Name-only
`route`/`addRoute` calls remain `unknown` because they can also register server APIs.

Express `app` and `Router` verb calls (`get`, `post`, `put`, `patch`, `delete`,
`head`, `options`, `all`) with at least two arguments are reported as
`router-call` candidates only when the receiver resolves through stable lexical
initializers to an `express` factory (`express()` or `express.Router()` imported
from `"express"` or loaded through an unmodified `require("express")`) and neither
the receiver binding, that method property, nor the corresponding method slot on
the exported method source (`express.application` for apps, and `express.Router`
or `Router.prototype` for routers) can have been reassigned or exposed to unknown
code before the route call. Express copies `application` verb methods onto each
app as own properties when `express()` runs, so writes to
`express.application.<verb>` only disqualify apps created after that write,
whereas router verb lookups stay on the live `Router.prototype` chain. Reassigning
an export property such as `express.Router` itself after the receiver was created, replacing a prototype
container such as `express.application` after the instance was created, changing
an unrelated prototype method or method slot, or calling an unchanged Express
middleware helper such as `express.json()` does not disqualify the call. A helper
slot on the mutable default / CommonJS export object (`import e from "express"`
or `require("express")`) counts as unchanged only when no alias of that same
export object has rewritten or exposed the helper property to unknown code
before that specific helper call. A native ESM namespace import (`import * as ns
from "express"`) reads frozen namespace snapshot properties that writes or
escapes of the default export object do not modify, so those checks apply to
namespace imports separately when static imports use native ESM semantics. In
CommonJS loader contexts (such as `.cts`) namespace imports resolve to the
CommonJS export object and follow the mutable export object checks above.
CommonJS-lowered imports (such as `import { Router } from "express"` in `.cts`)
must still resolve to an unchanged `require("express")` slot at the factory call
site. A namespace import (`import * as express from "express"`) supports
`express.Router()` directly, but is treated as a callable `express()` app factory
only when CommonJS loader evidence shows it is not a native ESM namespace object. Factory provenance requires a single module or `require` origin: factories
whose `Router` export can have been rewritten before the factory call, or whose
factory binding has local or conditional alternatives alongside a candidate
`require`, remain unproven. Factories whose `Router` export can have been
rewritten before capture or call — directly, through another alias, through a
shared `require("express")` cache reference, or after an earlier escape of the
export object to unknown code — also remain unproven, while escapes from prior
unmodified Express factory calls and writes to unrelated export properties do
not disqualify them. Supported literal paths must start with `/` (slashless
Express verb literals remain unknown rather than gaining a leading slash);
non-literal paths on proven Express receivers remain explicit `router-call`
unknowns and own their nested literal fragments plus reaching literal
initializer/reference sources of dynamic path identifiers so stale values from
earlier assignments do not surface as generic route constants; assignments that
cannot precede the route call are not treated as reaching sources. Settings getters such as `app.get("title")`,
single-argument calls such as `app.get("/x")`, `axios.get("/x")`, unproven
receivers, `app.use` mount prefixes, and `__importDefault(require("express"))`
interop wrappers do not produce these routes. `app.route('/x')` keeps its
name-based `router-call` behavior rather than being emitted a second time by verb
matching; separate registration statements at the same path stay separate
occurrences of one route pattern.

Next page-source segments keep their filename spelling when converted to route
patterns. Next's [page-path conversion](https://github.com/vercel/next.js/blob/v16.4.2/packages/next/src/shared/lib/page-path/absolute-path-to-page.ts#L21-L39)
removes page extensions and the `index` tail without URI-decoding segments, so
ordinary percent sequences are not decoded: `%61` and `a` remain separate
candidates and a literal `%` is retained. Its [App pathname normalizer](https://github.com/vercel/next.js/blob/v16.4.2/packages/next/src/server/normalizers/built/app/app-pathname-normalizer.ts#L5-L18)
specifically applies the [underscore normalizer](https://github.com/vercel/next.js/blob/v16.4.2/packages/next/src/server/normalizers/underscore-normalizer.ts#L2-L9),
which maps `%5F` to `_`; private-folder checks apply to the source spelling
before that escape is mapped. When classifying a chunk URL, REA reads its
pathname, then applies these same Next-specific rules. This is static source-path
interpretation, not browser request-path decoding or reachability.

Metro compiles `require.context` into
`Object.defineProperties({}, {"./file.tsx": getter, ...})`, and Expo Router web
exports bundle the app directory this way. The scanner checks an unshadowed
`Object.defineProperties` call on a new object, with statically visible getters
for every file. When every key is a `./`-relative `.js`, `.jsx`, `.ts` or `.tsx`
file and at least one is a `_layout` or `+` file, each other key becomes an `expo-router-context-key`
occurrence at the key literal. Expo Router file conventions convert it: groups,
including `(a,b)` group arrays, contribute no segment; `[id]` maps to `:id` and
`[...rest]` to `:rest+`; a trailing `index` names its directory; platform
extensions select the same route; and `+api` files keep their API path.
Layouts and other `+` files, such as `+not-found` and `+html`, are not URL
patterns. These occurrences have low confidence and `inferred` derivation. A
bundled key does not establish which platform, navigator or server serves the
file, so it adds no classification of its own; the existing path-name
heuristic still applies, and `./login.tsx` becomes `/login`, classified
`system` by `path-name-heuristic`. A file map without a layout or `+` file
keeps an interpretation unknown instead of becoming routes.

Known capture omissions remain inline in `summary.reported_capture_omissions`
and queryable as `unknowns` of kind `capture-omission`. Each keeps a stable gap ID,
its script-record/script-source unit, and the reported count (including `null`
for unknown). They do not invent missing script identities or source ranges.

Counts describe deduplicated patterns in the provided code sources. They are
not a denominator for complete application or capture coverage. In particular,
server-only, lazy, inaccessible, or unselected sources may be missing.
`coverage.application_routes` always remains `unknown`; parsing and candidate
enumeration have their own completeness. Static work and fact admission share
the existing 8 MiB per-source transfer ceiling, and the root inventory has an
8 MiB admission budget. Exhaustion preserves a prefix with explicit capacity;
the serialization owner also admits route facts within the actual space left by
legacy facts. `result-bytes` capacity preserves an earlier work-capacity reason;
if even that envelope cannot fit, the optional route facet remains unmeasured.
These are accounting bounds, not a claim that total process memory is 8 MiB.

Projection only reduces delivery, not analysis work. Retained immutable Evidence
can reuse validated tables through a weak cache with the snapshot's lifetime;
subject identity is checked on every query. No live state or source content is
cached as current. Use existing source selection and resource controls when
they match the investigation, keeping their partial coverage visible.
