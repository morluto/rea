---
name: reverse-engineer-anything
description: Analyze native, managed, Electron/JavaScript, packaged, firmware, and browser artifacts with REA. Use REA when a question depends on a shipped artifact, decompilation, or explicitly requested runtime evidence. Skip REA for ordinary analysis of a complete source repository.
---

# REA marketplace skill

This plugin registers the REA MCP server and pins its npm package.
Use the connected server's advertised tools and schemas. For workflow
guidance, read the skill and follow its references at this release tag:

[REA release skill](https://github.com/morluto/rea/blob/rea-agents-7.0.0/.agents/skills/reverse-engineer-anything/SKILL.md) <!-- x-release-please-version -->

If the connected server advertises guidance tools, use those to read its
installed workflow documentation. If the release instructions are
unavailable, use only the connected catalog or the pinned CLI's help.
Keep target access, engine installation, and execution within the
operator's authorized scope.

## Connection recovery

If REA tools are missing, confirm that the plugin is enabled, then
reconnect or restart the client once. If tools remain unavailable, inspect
the client's MCP launch error, including Node and npm availability. A
plugin owns its registration. Use the client's plugin controls to repair it.

When use of the CLI is authorized, inspect the pinned CLI's available
commands before choosing one:

<!-- x-release-please-start-version -->

```sh
npx -y rea-agents@7.0.0 --help
```

<!-- x-release-please-end -->

Run `npx -y rea-agents@7.0.0 <command>` <!-- x-release-please-version --> from
a trusted directory outside the target project and pass absolute target
paths. For transport failures, retry a call only if it is safe to repeat
or known not to have started.
