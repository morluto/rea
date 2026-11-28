# A temporary MCP session

REA can serve its tools over MCP for the length of one task and leave nothing behind.
The client owns the connection lifecycle; REA only answers on the stream it is given.

## When to use a session instead of the CLI

The CLI is the default: one command, one answer, no state. Reach for a session when a
task needs several dependent calls against the same target — paged inventory rows,
retained Evidence either read or written back, or an edit that the next read has to see.

## Start a session without registering anything

```bash
rea --mcp
```

That starts the MCP stdio server on the current process. Nothing is written to any
client configuration, so there is nothing to restore: when the client closes the pipe,
the server exits and the session's state goes with it.

Point a client at that command directly, or register it once and remove it afterwards
when the client cannot hold a command of its own:

```bash
rea mcp add --agent <client>      # register this client's configuration
rea mcp doctor                    # validate startup and tool listing
rea uninstall                     # remove every REA-owned registration and skill file
rea uninstall --project <dir>     # remove only the project-scoped Pi/OpenCode entries
rea uninstall --purge-data        # also remove REA caches and state
```

`rea uninstall` reports each configuration it rewrites and restores the original file
when a write cannot be verified, so an interrupted run leaves the previous state rather
than a half-written one.

## What a session adds, and what it costs

A session retains what separate commands cannot: the Evidence a target produced, the
page a caller stopped at, and an edit that later reads observe. The cost is that the
state lives as long as the connection, so a client that opens a session per question
gains nothing over the CLI and pays for a server each time.

## Limits worth knowing before you start

- REA does not start a persistent service, install analysis engines, or keep a session
  alive after the client disconnects.
- Whether a client can open a second connection mid-task is the client's decision, not
  REA's; a client that only reads its configuration at startup needs the registration in
  place before the session begins.
- `rea mcp doctor` reports whether a configured server starts and lists its tools. It
  does not prove your client will connect, and it does not touch a running session.
- Cleanup is REA-owned only. A registration you added by hand, or a skill file you
  edited locally, is outside what `rea uninstall` rewrites, and the command reports what
  it could not establish as owned.
