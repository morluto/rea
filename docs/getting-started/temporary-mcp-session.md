# A temporary MCP session

REA can serve tools over stdio for one task without changing a client registration.
Ending the connection does not delete saved Evidence, caches, or files produced during
analysis. The client owns the connection lifecycle.

## When to use a session instead of the CLI

The CLI is the default for a single command. Use MCP when dependent calls benefit from
one open target and provider session, such as paging through an inventory and reading
its retained Evidence. CLI commands can also preserve Evidence through
`--evidence_output`, `--evidence-bundle`, and retained-result recovery. See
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

Identify the client's exact configuration file and scope before changing it. Preserve
its existing contents and any existing `rea` entry. Follow
[client configuration and troubleshooting](client-configuration.md) for the selected
client and scope, then add the registration:

```bash
rea mcp add --agent <client>
```

A client that reads its configuration only at startup needs the registration in place
before it starts. When the task is complete, remove only the entry introduced for this
task, or restore the previous entry. Restore a whole-file backup only if no unrelated
changes occurred meanwhile. Restart the affected client and verify its configuration.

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

For an intentional removal of REA across clients, see
[uninstalling REA](installation.md#diagnose-update-and-remove). That broader operation is separate from
ending a temporary session: it can remove other REA registrations and owned skill files,
and its data-purge option affects pre-existing caches and state.

## Limits worth knowing before you start

- Starting the stdio server does not install analysis engines or a persistent service.
- Whether a client can open another connection mid-task is the client's decision.
- Reopening a connection creates another session; retain the Evidence needed to resume
  work and do not assume the new connection has the old session's open targets.
