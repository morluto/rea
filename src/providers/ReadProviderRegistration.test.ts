import * as fs from "node:fs/promises";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../resources/ArtifactResourceScope.js";
import { readBinaryNinjaConfiguration } from "../binaryNinja/BinaryNinjaConfiguration.js";
import { ok } from "../domain/result.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import * as regularFile from "../filesystem/RegularFile.js";
import { readIdaConfiguration } from "../ida/IdaConfiguration.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { readProviderRegistration } from "./ReadProviderRegistration.js";
import { interceptFileCloses } from "../../tests/support/interceptFileCloses.js";

vi.mock("node:fs/promises", { spy: true });
afterEach(() => vi.restoreAllMocks());

const LIMIT = 65_536;
const REGISTRATION = JSON.stringify({ command: "server" });
const SIGNATURE = Buffer.from([0xef, 0xbb, 0xbf]);

const registrationFile = async (content: string | Uint8Array) => {
  const root = await createTestTempDirectory("rea-registration-");
  const path = join(root, "mcp.json");
  await writeFile(path, content);
  return path;
};

const resourceOwner = () => {
  const retained: { close(): Promise<void> }[] = [];
  onTestFinished(async () => {
    vi.restoreAllMocks();
    for (const resource of retained) await resource.close();
  });
  const resourceScope: RetainedResourceScope = {
    retain: (resource) => retained.push(resource),
    run: (operation) => operation(),
  };
  return { retained, resourceScope };
};

const read = (
  path: string,
  options: Partial<Parameters<typeof readProviderRegistration>[1]> = {},
) =>
  readProviderRegistration(
    path,
    { resourceScope: resourceOwner().resourceScope, ...options },
    {
      setting: "REA_FIXTURE_CONFIG",
      label: "Fixture",
      operation: "fixture:registration",
      parse: ok<unknown>,
    },
  );

const rejection = async (...args: Parameters<typeof read>) => {
  const result = await read(...args);
  if (result.ok) throw new Error("Expected the registration to be refused");
  return result.error;
};

const growAfterOpen = (path: string) => {
  const open = regularFile.openRegularFile;
  vi.spyOn(regularFile, "openRegularFile").mockImplementation(
    async (...args) => {
      const source = await open(...args);
      await appendFile(path, " ".repeat(LIMIT));
      return source;
    },
  );
};

const denyFirstClose = (onClose?: () => void) =>
  vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async () => {
      onClose?.();
      throw new Error("descriptor close denied");
    });

describe("registration content", () => {
  it.each([Buffer.alloc(0), SIGNATURE])(
    "bounds the bytes, counting a signature of %j",
    async (prefix) => {
      const content = Buffer.concat([prefix, Buffer.from(REGISTRATION)]);
      const atLimit = Buffer.alloc(LIMIT, " ");
      content.copy(atLimit);
      expect(await read(await registrationFile(atLimit))).toEqual({
        ok: true,
        value: { command: "server" },
      });
      const past = Buffer.concat([atLimit, Buffer.from(" ")]);
      expect(await rejection(await registrationFile(past))).toMatchObject({
        message: expect.stringContaining("64 KiB"),
        settings: [{ setting: "REA_FIXTURE_CONFIG" }],
      });
    },
  );

  it("reads signed non-ASCII content with CRLF line endings", async () => {
    const path = await registrationFile('\uFEFF{\r\n"command": "sérver"\r\n}');
    expect(await read(path)).toEqual({
      ok: true,
      value: { command: "sérver" },
    });
  });

  it.each([
    ["a repeated signature", [SIGNATURE, SIGNATURE, REGISTRATION], "JSON file"],
    ["a signature after a space", [" ", SIGNATURE, REGISTRATION], "JSON file"],
    ["a signature inside the JSON", ["{", SIGNATURE, "}"], "JSON file"],
    ["malformed JSON", ["malformed"], "JSON file"],
    [
      "malformed UTF-8",
      ['{"token":"fixture-secret', Uint8Array.of(0xff), '"}'],
      "valid UTF-8 JSON",
    ],
  ])("refuses %s without echoing it", async (_label, parts, reason) => {
    const path = await registrationFile(
      Buffer.concat(parts.map((part) => Buffer.from(part))),
    );
    const error = await rejection(path);
    expect(error).toMatchObject({
      _tag: "ConfigurationError",
      message: expect.stringContaining(reason),
    });
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("fixture-secret");
  });

  it("refuses an absent file and a directory", async () => {
    const path = await registrationFile(REGISTRATION);
    expect(await rejection(`${path}.absent`)).toMatchObject({
      message: expect.stringContaining("Cannot read Fixture registration"),
    });
    expect(await rejection(join(path, ".."))).toMatchObject({
      message: expect.stringContaining("regular JSON file"),
    });
  });
});

describe("registration descriptor ownership", () => {
  it.each([
    ["admission", "completed"],
    ["growth", "completed"],
    ["admission", "denied"],
    ["growth", "denied"],
    ["admission", "cancelled"],
    ["growth", "cancelled"],
    ["admission", "cancelled-and-denied"],
    ["growth", "cancelled-and-denied"],
  ] as const)(
    "keeps the size refusal from %s through a %s close",
    async (branch, outcome) => {
      const path = await registrationFile(
        branch === "admission" ? REGISTRATION.padEnd(LIMIT + 1) : REGISTRATION,
      );
      if (branch === "growth") growAfterOpen(path);
      const controller = new AbortController();
      const reason = new Error("cancel while closing");
      const cancels = outcome.startsWith("cancelled");
      const denies = outcome.endsWith("denied");
      interceptFileCloses(
        ({ close }) => {
          if (cancels) controller.abort(reason);
          return denies
            ? Promise.reject(new Error("descriptor close denied"))
            : close();
        },
        { once: true },
      );
      const { retained, resourceScope } = resourceOwner();
      const error = await rejection(path, {
        resourceScope,
        signal: controller.signal,
      });
      expect(error).toMatchObject({
        message: expect.stringContaining("64 KiB"),
        cleanupIncomplete: denies,
        secondaryFailures: cancels
          ? [{ _tag: "AnalysisCancelledError", cause: reason }]
          : [],
      });
      expect(retained).toHaveLength(denies ? 1 : 0);
      if (!denies) return;
      expect(error).toMatchObject({
        cleanup: {
          reason: expect.stringContaining("descriptor close denied"),
          resources: [path],
        },
      });
      await rm(path);
      await retained[0]!.close();
      expect(error).toMatchObject({ cleanupIncomplete: false });
    },
  );

  it("preserves the caller's reason without opening the file", async () => {
    const path = await registrationFile(REGISTRATION);
    const reason = new Error("stop registration inspection");
    vi.mocked(fs.open).mockClear();
    await expect(
      read(path, { signal: AbortSignal.abort(reason) }),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError", cause: reason });
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("retains the descriptor when its close fails after cancellation at open", async () => {
    const path = await registrationFile(REGISTRATION);
    const controller = new AbortController();
    const reason = new Error("cancel after opening");
    const open = vi.mocked(fs.open).getMockImplementation() ?? fs.open;
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      controller.abort(reason);
      return handle;
    });
    denyFirstClose();
    const { retained, resourceScope } = resourceOwner();
    const cancellation: unknown = await read(path, {
      resourceScope,
      signal: controller.signal,
    }).catch((cause: unknown) => cause);
    expect(cancellation).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: true,
    });
    expect(retained).toHaveLength(1);
    await retained[0]!.close();
    expect(cancellation).toMatchObject({ cleanupIncomplete: false });
  });

  it.each([
    { provider: "IDA", readConfiguration: readIdaConfiguration },
    {
      provider: "Binary Ninja",
      readConfiguration: readBinaryNinjaConfiguration,
    },
  ])(
    "gives $provider's caller the descriptor and cancellation of a denied close",
    async ({ readConfiguration }) => {
      const path = await registrationFile(
        JSON.stringify({ url: "http://127.0.0.1:8745/mcp" }),
      );
      const controller = new AbortController();
      const reason = new Error("cancel while closing");
      for (const signal of [undefined, controller.signal]) {
        denyFirstClose(() => {
          if (signal !== undefined) controller.abort(reason);
        });
        const { retained, resourceScope } = resourceOwner();
        const settled = await readConfiguration(path, {
          resourceScope,
          ...(signal === undefined ? {} : { signal }),
        }).catch((cause: unknown) => ({ ok: false as const, error: cause }));
        if (settled.ok) throw new Error("Expected the close to fail");
        expect(settled.error).toMatchObject({
          cleanupIncomplete: true,
          ...(signal === undefined
            ? { _tag: "ConfigurationError" }
            : { _tag: "AnalysisCancelledError", cause: reason }),
        });
        expect(retained).toHaveLength(1);
        await retained[0]!.close();
        expect(settled.error).toMatchObject({ cleanupIncomplete: false });
      }
    },
  );

  it("cancels a registration read waiting for retained cleanup", async () => {
    const path = await registrationFile(REGISTRATION);
    const resources = new ArtifactResourceScope();
    onTestFinished(() => resources.close());
    const gate = phaseGate();
    let releases = 0;
    const owner: ArtifactResourceOwner = {
      kind: "lease",
      resource: path,
      lease: {
        release: async () => {
          releases += 1;
          if (releases === 1)
            throw new Error("injected registration cleanup failure");
          await gate.hold();
        },
      },
    };
    resources.retain(owner);
    expect((await resources.release(owner)).kind).toBe("failed");

    const controller = new AbortController();
    const reason = new Error("stop registration read");
    const reading = read(path, {
      resourceScope: resources.forCloseOwners(),
      signal: controller.signal,
    });
    try {
      await gate.reached(reading, "retained registration cleanup");
      controller.abort(reason);
      const settled = reading.then(
        () => ({ kind: "resolved" as const }),
        (cause: unknown) => ({ kind: "rejected" as const, cause }),
      );
      const outcome = await Promise.race([
        settled,
        nextTurn("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.kind !== "rejected") throw new Error("Expected cancellation");
      expect(outcome.cause).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
    } finally {
      controller.abort();
      gate.release();
      await reading.catch(() => undefined);
    }
    await nextTurn();
    expect(releases).toBe(2);
    expect(resources.hasPending).toBe(false);
  });
});
