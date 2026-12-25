<!-- Use a Conventional Commit title, such as docs(cli): fix the setup command. -->

## Change

<!-- State the problem, the expected behavior, and the change. Link the related
issue or discussion. For overlapping work, link the active PR or landed fix. -->

## Scope and impact

<!-- Describe affected CLI/MCP contracts, Evidence, platform support, packages,
and breaking changes when relevant. For target interaction, describe inputs,
authority, side effects, resource bounds, and cleanup. Mark unknowns. -->

Follow the [contribution scope](https://github.com/morluto/rea/blob/main/CONTRIBUTING.md#contribution-scope).
Link the maintainer decision for a new provider or a change involving target
execution, injection, mutation, or protection recovery. Resolve material
questions of scope, authority, side effects, and verification before merge.

<!-- CI generates docs/public/product-catalog.json and skills/. Edit their
source contracts and authored skills. -->

## Verification

<!-- List checks you ran and their results. Include the smallest useful evidence,
such as a base reproduction and regression, CLI/MCP output, or a rendered docs
check. Identify relevant real-provider coverage and gaps. -->

For code changes, use the applicable [boundary and lifecycle regressions](https://github.com/morluto/rea/blob/main/docs/development/testing.md#boundary-regressions).

## Author readiness

<!-- See CONTRIBUTING.md#pull-request-ownership-and-readiness. -->

Human owner: <!-- @GitHub-handle -->

- [ ] I reviewed the final diff and relevant existing code, understand the change and its edge cases, and take responsibility for the complete PR, including AI-assisted work.
- [ ] I checked the evidence above, confirmed it supports the current change, and recorded meaningful validation gaps.
- [ ] I declare this PR ready for initial maintainer review.
