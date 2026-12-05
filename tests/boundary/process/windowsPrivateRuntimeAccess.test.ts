import { describe, expect, it } from "vitest";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../../scripts/lib/verifier-fixture.mjs";
import {
  privateArtifacts,
  verifyRuntimeAccess,
  ownWindowsRuntimeAccess,
} from "../../../scripts/lib/windows-private-runtime-access.mjs";

const root = String.raw`C:\qualification\private-cafe`;
const owner = "S-1-5-21-1-2-3-1001";
const other = "S-1-5-21-1-2-3-1002";
const system = "S-1-5-18";
const readback = (sid: string, result: number) => ({
  root,
  sid,
  localUser: sid !== system,
  administrator: sid === system,
  control: 0,
  files: Object.fromEntries(privateArtifacts.map((file) => [file, result])),
});

describe("Windows private runtime access proof", () => {
  it("requires reads by the owner and SYSTEM and access denied for a different local user", () => {
    expect(verifyRuntimeAccess(root, owner, readback(owner, 0))).toBe("owner");
    expect(verifyRuntimeAccess(root, owner, readback(system, 0))).toBe(
      "SYSTEM",
    );
    expect(verifyRuntimeAccess(root, owner, readback(other, 5))).toBe(
      "unrelated user",
    );
  });

  it.each([
    { name: "hosted EOF", hosted: true, lines: [], released: false, ok: false },
    {
      name: "unconfirmed peer output",
      hosted: true,
      lines: [JSON.stringify(readback(other, 5))],
      released: false,
      ok: false,
    },
    {
      name: "confirmed shutdown before EOF",
      hosted: true,
      lines: ["hosted observers stopped"],
      released: true,
      ok: false,
    },
    { name: "manual EOF", hosted: false, lines: [], released: true, ok: false },
    {
      name: "hosted completion",
      hosted: true,
      lines: [
        "hosted observers stopped",
        JSON.stringify(readback(other, 5)),
        JSON.stringify(readback(system, 0)),
      ],
      released: true,
      ok: true,
    },
  ])(
    "releases the fixture according to observer ownership on $name",
    async ({ hosted, lines, released, ok }) => {
      const calls: string[] = [];
      const fixture = new VerifierFixture({
        path: root,
        close: async () => {
          calls.push("fixture");
        },
      });
      const access = ownWindowsRuntimeAccess(
        fixture,
        async () => {
          calls.push("commands");
        },
        () => {
          calls.push("runtime");
        },
      );
      const run = withVerifierFixture(fixture, () =>
        access.collect({
          root,
          ownerSid: owner,
          hosted,
          lines,
          publish: () => {
            calls.push("published");
          },
        }),
      );
      if (ok) await run;
      else
        await expect(run).rejects.toThrow(
          released ? "Missing read observations" : "Verifier cleanup failed",
        );
      expect(fixture.released).toBe(released);
      expect(calls).toEqual(
        released
          ? ["published", "commands", "runtime", "fixture"]
          : ["published", "commands"],
      );
    },
  );

  it.each([0, 2, 32])(
    "rejects a peer file result of %i instead of access denied",
    (result) => {
      const observation = readback(other, 5);
      observation.files["session.token"] = result;
      expect(() => verifyRuntimeAccess(root, owner, observation)).toThrow(
        /session.token/u,
      );
    },
  );

  it("rejects missing files, an inaccessible control and evidence from another root or authority", () => {
    const peer = readback(other, 5);
    for (const [changed, message] of [
      [{ files: {} }, /descriptor\.json/u],
      [{ root: `${root}-other` }, /different runtime/u],
      [{ control: 5 }, /could not read the adjacent control file/iu],
      [{ localUser: false }, /ordinary local user/u],
      [{ administrator: true }, /ordinary local user/u],
      [{ sid: owner }, /owner: descriptor\.json/u],
      [{ sid: system }, /SYSTEM: descriptor\.json/u],
    ] as const) {
      expect(() =>
        verifyRuntimeAccess(root, owner, { ...peer, ...changed }),
      ).toThrow(message);
    }
  });
});
