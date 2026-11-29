import { expect, it as test, onTestFinished, vi } from "vitest";

import { AnalysisCancelledError } from "../../../../src/domain/analysisErrorCore.js";
import { encryptedMacho } from "../../../../src/domain/apple/machoEncryption.fixture.js";
import { cancelReadWithFailingClose } from "../../../support/cancelReadWithFailingClose.js";
import { run, session } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

const encryptedSession = (cryptid: number) =>
  session("rea-kuna-macho-encryption-", {}, {}, undefined, undefined, {
    bytes: encryptedMacho(cryptid),
    format: "mach-o",
    architecture: "arm64",
  });

const encryptionNotes = async (cryptid: number) => {
  const { open } = await encryptedSession(cryptid);
  return (await run(open(), "health")).limitations.join("\n");
};

it("states the ciphertext offsets of an encrypted slice on Kuna results, with addresses unknown", async () => {
  const notes = await encryptionNotes(1);
  expect(notes).toContain(
    "Bytes 16384-32768 (input file offsets, end exclusive) of the slice at offset 0 are ciphertext (cryptid 1);",
  );
  expect(notes).not.toContain("0x100004000");
  expect(notes).toContain(
    "Kuna loaded REA's thin image of this slice, but REA has not verified that Kuna maps it at the slice's declared addresses; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
  );
});

it("adds no encryption limitation for an unencrypted slice", async () => {
  expect(await encryptionNotes(0)).not.toMatch(/ciphertext|Encryption status/u);
});

it("reports a cancelled encryption read with the descriptor cleanup it left, then releases it at close", async () => {
  const { open, target } = await encryptedSession(1);
  const client = open();
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const fault = await cancelReadWithFailingClose(
    target.path,
    controller,
    reason,
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const result = await client.execute(
    "health",
    {},
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cleanupPrimary?.cause).toBe(reason);
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toContain(target.path);
  fault.release();
  expect(await client.close()).toMatchObject({ ok: true });
  expect(fault.state.closeAttempts).toBe(2);
  expect(result.error.cleanupIncomplete).toBe(false);
});
