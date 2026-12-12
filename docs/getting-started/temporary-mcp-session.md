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

`rea uninstall` reports each configuration it rewrites and attempts to restore the
original file when a write cannot be verified. If restoration fails, it reports the
backup path for manual recovery. An interrupted run may leave completed changes in
place, so check the reported result and configuration before assuming cleanup finished.

## What a session adds, and what it costs

A session retains what separate commands cannot: the Evidence a target produced, the
page a caller stopped at, and an edit that later reads observe. The cost is that the
state lives as long as the connection, so a client that opens a session per question
gains nothing over the CLI and pays for a server each time.

Closing the connection ends the session, not everything the session wrote. Analysis that
publishes files — Kuna records project exports in a per-user cache — keeps them on disk
after the provider closes, and they are not part of session cleanup. `rea uninstall
--purge-data` removes REA caches and state; anything a provider published outside those
directories is yours to remove.

## Limits worth knowing before you start

- REA does not start a persistent service, install analysis engines, or keep a session
  alive after the client disconnects.
- Whether a client can open a second connection mid-task is the client's decision, not
  REA's; a client that only reads its configuration at startup needs the registration in
  place before the session begins.
- `rea mcp doctor` checks this installation's MCP adapter with the current runtime. It
  does not verify a client's registered command or launch environment, prove your client
  will connect, or touch a running session. See
  [client configuration and troubleshooting](client-configuration.md) for client setup
  checks.
- Ownership is matched by content, not by who wrote the file. `rea uninstall` recognizes
  a normal REA launcher in a registration whoever added it, and it treats a skill
  directory as REA's when `SKILL.md` carries the REA header — edits below that header, or
  in the reference files beside it, do not stop the removal. Back up any local edits
  before you run it, and read the reported result instead of assuming a hand-managed file
  was left alone.
