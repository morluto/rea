# Linux process observer

`src/process_observer.c` records the process tree of one command for
[Process Capture](../../docs/guides/runtime/process-capture.md#process-tree-events).
It uses task-scoped software performance events, so it sees the launched command
and its descendants and no other process. It needs no elevated privileges when
`kernel.perf_event_paranoid` is `2` or lower.

Build it on Linux 6.0 or later with a C compiler and static libc:

```sh
npm run build:linux-process-observer
```

The build writes the helper and its digest manifest to the ignored
`native/linux/build/` directory. REA verifies the digest, architecture and
package version before each capture. The npm package does not include the helper.

The helper has two modes. `launch` runs inside the capture terminal, connects to
a private socket, waits for release and replaces itself with the selected command.
`observe` checks that the peer is the process REA spawned, running as the same
user, before it attaches event collection to it. It writes the collected records
as JSON lines when asked to stop. It is linked
statically so that dynamic-loader settings meant for the command do not affect
the launcher.

Run the real-kernel tests after building:

```sh
npm run test:focused -- tests/boundary/process/processTreeEvents.test.ts
```

They are skipped on a host without the helper or the required kernel permission.
