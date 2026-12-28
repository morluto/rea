---
name: rea-bug-fix
description: Fix a reproduced REA defect at its owning boundary; use when a tool, contract, recovery, lifecycle, or result is wrong, not for new features or suite-wide CI audits.
---

# REA bug fix

Fix the cause once, where the fact is produced, and remove what the fix makes
redundant. Follow the checkout's `AGENTS.md`, the
[tool design guide](../../../docs/development/tool-design.md) and the
[testing guide](../../../docs/development/testing.md).

## Pin down an intermittent failure first

When a defect appears only on some runs, one passing run proves nothing. Loop
one command that fails on the reported symptom and record its failure rate.
Raise the rate with repetition, load or a narrower timing window, then remove
inputs and steps one at a time while it still fails. Run the same loop on the
base and fixed revisions, long enough that the base would have failed. If it
never fails, report what you tried instead of guessing at a fix.

## Trace the defect to its owner

Start from what the agent or user actually sees, then follow the call inward
until you reach the code that decides the wrong fact. Common boundaries, in
the order a call crosses them:

1. The advertised schema clients receive (the served `tools/list`, not the
   canonical contract).
2. Input validation and its error rewrite.
3. Admission: whether the tool can run in the current session.
4. Provider and session state: lifecycle stages the provider owns.
5. Error projection: code, retry semantics, recovery and remediation.
6. Result delivery: budgets, summaries and retained Evidence.

Decide where the fix belongs. A shared boundary owns how facts are carried,
formatted and enforced; the producer owns facts only it knows, such as a
lifecycle outcome, a measured limit, a current revision or the next tool. A
downstream repair cannot restore a fact the producer never recorded.

## Check siblings before fixing

Search for the same decision made elsewhere: duplicated factories, hand-built
copies of shared text, per-client or per-tool name branches, and parallel
checks that can disagree. Group confirmed instances under one root cause and
fix them together. Similar wording alone does not establish another instance;
reproduce it.

## Prove it with an independent oracle

Write the regression first and show it fails on the base revision for the
reported reason. Take expected values from independent facts, such as a
literal, a fake's observed calls, or the served schema, never from the
production function under test. Assert the key fact the bug broke (identity,
linkage, coverage, retry semantics, recovery, what was written or released),
not only that an error occurred. Prefer a public CLI/MCP workflow, then a
production-boundary test. When an existing test asserts the buggy value,
update it with the fix instead of keeping both.

## Remove what the fix supersedes

Delete the copies, fallbacks, aliases, wrappers and tests the new owner
replaces, after checking their consumers. Keep malformed-input, cancellation,
cleanup, permission, capacity and target-identity coverage.

## Keep it simple

Make the smallest change that removes the observed problem. Do not add a new
mechanism, setting or abstraction for a theoretical or client-dependent gain;
if one seems needed, state the concrete failure mode, likelihood and cost and
get agreement first. Mark output or input changes that break a previously
valid call as breaking, with migration.

Report the root cause, the structural fix, the sibling paths checked, the
validation you ran, and anything left for later.
