import assert from "node:assert/strict";
import * as z from "zod";
import type { VerifierFixture } from "./verifier-fixture.mjs";

export const privateArtifacts = [
  "descriptor.json",
  "session.token",
  "snapshot.bin",
  "session.log",
  "project/data.bin",
] as const;

const observation = z.strictObject({
  root: z.string(),
  sid: z.string().regex(/^S-1-(?:5-18|5-21-(?:\d+-){3}\d+)$/u),
  localUser: z.boolean(),
  administrator: z.boolean(),
  control: z.number().int(),
  files: z.record(z.enum(privateArtifacts), z.number().int()),
});

export function verifyRuntimeAccess(
  root: string,
  ownerSid: string,
  input: unknown,
) {
  const observed = observation.parse(input);
  assert.equal(
    observed.root,
    root,
    "Observation belongs to a different runtime",
  );
  assert.equal(
    observed.control,
    0,
    "Peer could not read the adjacent control file",
  );
  const role =
    observed.sid === "S-1-5-18"
      ? "SYSTEM"
      : observed.sid === ownerSid
        ? "owner"
        : "unrelated user";
  if (role !== "SYSTEM") {
    assert.ok(
      observed.localUser && !observed.administrator,
      "Expected an ordinary local user",
    );
    assert.equal(
      observed.sid.slice(0, observed.sid.lastIndexOf("-")),
      ownerSid.slice(0, ownerSid.lastIndexOf("-")),
      "Expected accounts on the same machine",
    );
  }
  for (const file of privateArtifacts) {
    assert.equal(
      observed.files[file],
      role === "unrelated user" ? 5 : 0,
      `${role}: ${file}`,
    );
  }
  return role;
}

/** Keep a published fixture until its commands and the hosted observers have stopped. */
export function ownWindowsRuntimeAccess(
  fixture: Pick<VerifierFixture, "releaseAfter">,
  closeCommands: () => Promise<void>,
  closeRuntime: () => void | Promise<void>,
) {
  let awaitingShutdown = false;
  const close = fixture.releaseAfter(async () => {
    await closeCommands();
    assert.ok(
      !awaitingShutdown,
      "Retaining the runtime because observer shutdown did not confirm",
    );
    await closeRuntime();
  });
  return {
    close,
    async collect(options: {
      root: string;
      ownerSid: string;
      hosted: boolean;
      lines: AsyncIterable<string> | Iterable<string>;
      publish: () => void;
      signal?: AbortSignal;
    }) {
      const pending = new Set(["SYSTEM", "unrelated user"]);
      awaitingShutdown = options.hosted;
      options.publish();
      for await (const line of options.lines) {
        if (awaitingShutdown) {
          assert.equal(
            line,
            "hosted observers stopped",
            "Missing observer shutdown confirmation",
          );
          awaitingShutdown = false;
          continue;
        }
        const role = verifyRuntimeAccess(
          options.root,
          options.ownerSid,
          JSON.parse(line),
        );
        assert.ok(
          pending.delete(role),
          `Unexpected or repeated ${role} observation`,
        );
        if (pending.size === 0) return;
      }
      options.signal?.throwIfAborted();
      throw new Error(`Missing read observations: ${[...pending].join(", ")}`);
    },
  };
}
