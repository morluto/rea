# How REA records evidence

REA records what a tool observed about a selected target. The result identifies
the target and the producer, describes any limits, and gives readers an ID to
cite. A separate verification workflow can test whether a reconstruction
preserves the behavior the analyst specified.

<a id="rea-reverse-engineer-anything-—-guide"></a>
<a id="rea-reverse-engineer-anything--guide"></a>
<a id="contents"></a>

## Setup

Follow [Installation and setup](getting-started/installation.md) to connect an
MCP client or use the CLI.

## Usage

### Best way to use REA (agent-driven)

Give your agent a target you are authorized to inspect and one concrete
question. Ask it to cite the Evidence for each conclusion and name what it could
not establish. The [MCP prompt guide](getting-started/mcp-prompts.md) has examples.

<a id="practical-tips"></a>

### CLI Evidence patterns

Save CLI results to reuse them across invocations. The
[CLI guide](getting-started/cli.md#import-export-and-compare-evidence) shows how
to import, export, compare, and page saved Evidence. See its
[snapshot workflow](getting-started/cli.md#use-snapshot-evidence-in-file-based-workflows)
when reusing an analysis snapshot.

### Limits and obfuscation

Check [supported targets and requirements](reference/supported-targets.md) for
provider and format coverage. Treat unanswered questions as unknown. Runtime
analysis runs with your permissions. Use a suitable isolated environment when
you need to observe a target in execution.

## Evidence model

### Evidence records

Read the operation, subject, normalized result, confidence, and limitations
together. For example, a static reference identifies a location the tool found.
Runtime Evidence is needed to establish whether execution reached it.

Records and exported bundles declare `evidence_format: 2`. See the
[Evidence contract](reference/mcp-contracts.md#retained-application-evidence-inputs)
for the record shape and supported source selectors.

### Residual unknowns

A residual unknown is a versioned question that links to supporting or
contradicting Evidence. `update_unknown` replaces the current revision. The
[tool result contracts](reference/mcp-contracts.md#tool-results) describe unknown
records and updates.

### Hashing and identity (SHA-256)

The Evidence ID identifies the record's canonical semantic content, including
`subject.identity`. For a file, `subject.identity.sha256` records its byte digest.
Display names, the subject's local path, and provider-selection provenance are
outside the Evidence ID. Import recomputes the ID over the semantic content.

<a id="background-sha-256-collision-resistance"></a>

### Evidence Bundle

Export a bundle to retain observations and linked provenance across sessions.
Review it before sharing. REA redacts transport credentials and values explicitly
marked sensitive. Other captured data can remain in the bundle.

<a id="bundle-vs-unknowns-registry-vs-obligation-ledger"></a>

## Obligation Ledger

### Overview

The ledger evaluates reviewed reconstruction obligations against Evidence and a
manifest. Keep the original observation, the open question, and the verification
result distinct when reporting a conclusion.

<a id="reading-the-diagram"></a>

### Closure semantics

A claim reaches `verified` only when its manifest binding and proof satisfy the
[reconstruction obligation contract](reference/reconstruction-obligation-ledgers.md).
A residual-unknown ID on the obligation keeps the claim open even after the
unknown record itself is resolved. Review the obligation again when new Evidence
answers the question.

<a id="architecture-patterns"></a>
<a id="_1-content-addressed-immutable-evidence"></a>
<a id="1-content-addressed-immutable-evidence"></a>
<a id="_2-provider-neutral-domain-with-adapter-boundaries"></a>
<a id="2-provider-neutral-domain-with-adapter-boundaries"></a>
<a id="_3-session-owned-evidence-ledger"></a>
<a id="3-session-owned-evidence-ledger"></a>
<a id="_4-fail-closed-and-explicit-unknowns"></a>
<a id="4-fail-closed-and-explicit-unknowns"></a>
<a id="_5-conservative-derived-ledgers"></a>
<a id="5-conservative-derived-ledgers"></a>
<a id="_6-shared-cli-mcp-contracts-with-agent-aware-delivery"></a>
<a id="6-shared-cli-mcp-contracts-with-agent-aware-delivery"></a>
<a id="_7-ownership-and-lifecycle-invariants"></a>
<a id="7-ownership-and-lifecycle-invariants"></a>
<a id="pattern-summary"></a>
<a id="related-patterns"></a>
<a id="design-implications"></a>
<a id="for-agents-and-users"></a>
<a id="for-reconstruction-and-verification"></a>
<a id="for-tooling-and-workflow"></a>
<a id="trade-offs"></a>

For implementation guidance, see the [tool design guide](development/tool-design.md).

<a id="version-history"></a>
<a id="beta-observations-october-2026"></a>

See the [changelog](https://github.com/morluto/rea/blob/main/CHANGELOG.md) for
release history.
