import { beforeEach, expect, it, vi } from "vitest";
import { PackagedDarwinHelperError } from "./packagedDarwinHelper.js";
import { createSystemProcessOwnershipHost } from "./ProcessOwnershipObservation.js";
import {
  readProcessRunToken,
  readProcessRunTokens,
} from "./ProcessRunTokenObservations.js";

const reader = vi.hoisted(() => ({
  prepare: vi.fn(async () => undefined),
  read: vi.fn(),
  identities: vi.fn(),
  close: vi.fn(async () => undefined),
}));
vi.mock("./DarwinProcessRunTokenReader.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./DarwinProcessRunTokenReader.js")
  >()),
  createDarwinProcessRunTokenReader: () => reader,
}));
vi.mock("./ExecFileOutput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: vi.fn(async () => ({
    stdout: "123 1 123 501 S fixture\n",
    stderr: "",
  })),
}));
beforeEach(() => {
  reader.read.mockReset();
  reader.identities.mockReset();
});
const row = {
  pid: 123,
  parentPid: 1,
  processGroupId: 123,
  state: "S",
  command: "fixture",
};

it.each([
  "identities",
  "baseline",
  "batch tokens",
  "single token",
  "token observations",
])(
  "preserves a packaged-helper launch failure after preparation through %s",
  async (operation) => {
    const failure = new PackagedDarwinHelperError(
      "/fixture/rea/rea-process-token-reader",
      Object.assign(new Error("launch blocked"), { code: "EPERM" }),
    );
    reader.read.mockRejectedValue(failure);
    reader.identities.mockRejectedValue(failure);
    const host = createSystemProcessOwnershipHost("darwin", {});
    await host.prepare?.();
    const observing =
      operation === "identities"
        ? host.processIdentities!([row])
        : operation === "baseline"
          ? host.captureBaseline!()
          : operation === "batch tokens"
            ? host.runTokens!([row])
            : operation === "single token"
              ? readProcessRunToken(host, row.pid)
              : (async () => {
                  for await (const observation of readProcessRunTokens(host, [
                    row,
                  ]))
                    void observation;
                })();
    await expect(observing).rejects.toBe(failure);
    expect(failure.message).toContain(failure.path);
    expect(failure.message).toContain("Reinstall REA");
    await host.close?.();
  },
);

it("keeps ordinary per-process absence and unreadable baseline handling", async () => {
  const host = createSystemProcessOwnershipHost("darwin", {});
  reader.identities.mockResolvedValue(
    new Map([[row.pid, { state: "absent", reason: "not-in-snapshot" }]]),
  );
  expect(await host.processIdentities!([row])).toEqual(
    new Map([[row.pid, { state: "absent", reason: "not-in-snapshot" }]]),
  );
  reader.identities.mockResolvedValue(
    new Map([
      [row.pid, { state: "unavailable", reason: "process unreadable" }],
    ]),
  );
  await expect(host.captureBaseline!()).rejects.toMatchObject({
    code: "identity_snapshot_unavailable",
  });
  await host.close?.();
});
