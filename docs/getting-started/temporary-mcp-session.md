# A temporary MCP session

REA can serve tools over stdio for one task without changing a client registration.
Ending the connection does not delete saved Evidence, caches, or files produced during
analysis. The client owns the connection lifecycle.

## When to use a session instead of the CLI

The CLI is the default for a single command. Use MCP when dependent calls benefit from
one open target and provider session, such as paging through an inventory and reading
its retained Evidence. Use `--evidence_output` on supporting CLI commands to
save results. Use `--evidence-bundle` on a later command to resolve IDs from a
saved bundle. See
[limits and recovery](../reference/limits-and-recovery.md).

## Start a session without registering anything

```bash
rea --mcp
```

Point a client that supports a directly supplied server command at this command. It
starts the MCP stdio server in the current process and does not write client
configuration. When the client closes the connection, REA closes the session and its
provider resources. Check any cleanup diagnostics before treating cleanup as complete.
Saved Evidence and published output files remain separate from the connection.

## When the client needs a registration

Check the configuration file and scope for your client in
[client configuration and troubleshooting](client-configuration.md). Reuse a working
`rea` entry in that scope. Before adding or replacing an entry, back up the file if
it exists.

`rea mcp add --agent <client>` selects the client's global scope by default,
even when run from a project. For a project-only Claude Code registration, run
this from the project root instead:

```bash
rea mcp add --agent claude-code --no-global
```

This writes the project's `.mcp.json`, not the user-level `.claude.json`.
If your client doesn't support project registration, use its supported profile
or registration scope rather than assuming it can isolate one project.

A client that reads its configuration only at startup needs the registration in
place before it starts. After the task, remove only the entry you added or restore
the previous entry in that same file. Restore a whole-file backup only if no
unrelated changes occurred meanwhile. Restart the affected client and verify its
configuration.

`rea mcp doctor` checks this installation's MCP adapter with the current runtime. It
does not verify a client's registered command or launch environment, prove your client
will connect, or touch a running session.

## Finish and verify cleanup

Treat these as separate outcomes:

- End the client connection and inspect REA's process and provider cleanup diagnostics.
- If you changed a registration, restore that entry and verify the selected client's
  configuration. A direct server command needs no registration cleanup.
- List any retained Evidence, caches, exports, and other output files that the task
  created. Keep or remove those outputs according to the task; closing MCP does not
  remove them. Kuna project exports, for example, can remain in a per-user cache after
  the provider closes.

Plain `rea uninstall` targets REA-owned user registrations and managed skills,
even when run from the project root. It leaves the project's `.mcp.json` in
place. See [which data `--purge-data` removes](installation.md#diagnose-update-and-remove).

If you want to remove **all** REA-owned registrations from supported project
files in that directory, use `rea uninstall --project DIR --json` with the
project root in place of `DIR`. Check each reported `configuration_path`.
Several clients can share `.mcp.json`, so the result can list `copilot_cli`
even for the Claude Code example above. If other registrations need to stay,
remove only the entry you added as described above. See
[uninstalling REA](installation.md#diagnose-update-and-remove) for removal scopes.

## Limits worth knowing before you start

- Starting the stdio server does not install analysis engines or a persistent service.
- Whether a client can open another connection mid-task is the client's decision.
- Reopening a connection creates another session; retain the Evidence needed to resume
  work and do not assume the new connection has the old session's open targets.
