import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { compileIbtoolFixture } from "../fixtures/ibtool.js";

const command = vi.hoisted(() => ({
  exec: vi.fn(),
  close: vi.fn(),
  lstat: vi.fn(),
  cleanupResources: [] as string[],
}));

vi.mock("../../scripts/lib/verify-commands.mjs", () => ({
  createVerifierCommands: async () => command,
}));

vi.mock("node:fs/promises", () => ({ lstat: command.lstat }));

const compilerExit = (code: number, stdout = "", stderr = "") =>
  Object.assign(new Error("compiler exit"), {
    name: "VerifierCommandExitError",
    code,
    snapshot: {
      signal: null,
      stdout: { observedBytes: Buffer.byteLength(stdout), text: stdout },
      stderr: { observedBytes: Buffer.byteLength(stderr), text: stderr },
    },
  });

const fsError = (code: string) => Object.assign(new Error(code), { code });
const source = "Fixture.xib";
const output = "Fixture.nib";

beforeEach(() => {
  command.exec.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
  command.close.mockReset().mockResolvedValue(undefined);
  command.lstat.mockReset().mockRejectedValue(fsError("ENOENT"));
  command.cleanupResources.length = 0;
});

const silentExitAfter = (elapsed: number) => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
  });
  const exit = compilerExit(255);
  command.exec.mockImplementationOnce(async () => {
    now.mockReturnValue(elapsed);
    throw exit;
  });
  return exit;
};

it("retries a silent exit once with the remaining compile budget", async () => {
  silentExitAfter(37_500);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => {
    warning.mockRestore();
  });

  await compileIbtoolFixture(source, output);

  expect(warning).toHaveBeenCalledExactlyOnceWith(
    "Interface Builder fixture compilation recovered after ibtool exited with code 255 without diagnostics.",
  );

  expect(command.exec).toHaveBeenCalledTimes(2);
  expect(command.lstat).toHaveBeenCalledExactlyOnceWith(output);
  const [first, second] = command.exec.mock.calls;
  expect(second?.slice(0, 2)).toEqual(first?.slice(0, 2));
  expect(first?.[2]).toEqual({ timeout: 90_000 });
  expect(second?.[2]).toEqual({ timeout: 52_500 });
  expect(command.close).toHaveBeenCalledTimes(1);
});

it("stops when the silent exit consumes the compile budget", async () => {
  const exit = silentExitAfter(90_000);

  await expect(compileIbtoolFixture(source, output)).rejects.toHaveProperty(
    "cause",
    exit,
  );
  expect(command.exec).toHaveBeenCalledTimes(1);
  expect(command.close).toHaveBeenCalledTimes(1);
});

it.each([
  [255, "<plist>compiler diagnostic</plist>", ""],
  [255, "", "launcher diagnostic"],
  [1, "", ""],
] as const)(
  "preserves compiler exit %s and its diagnostics",
  async (code, stdout, stderr) => {
    const exit = compilerExit(code, stdout, stderr);
    command.exec.mockRejectedValueOnce(exit);

    await expect(compileIbtoolFixture(source, output)).rejects.toMatchObject({
      message: expect.stringContaining(`ibtool exited with code ${code}`),
      cause: exit,
    });
    expect(command.exec).toHaveBeenCalledTimes(1);
    expect(command.lstat).not.toHaveBeenCalled();
  },
);

it.each(["existing output", "unreadable output", "retained process"] as const)(
  "stops after a silent exit with %s",
  async (reason) => {
    const exit = compilerExit(255);
    command.exec.mockRejectedValueOnce(exit);
    if (reason === "existing output") command.lstat.mockResolvedValueOnce({});
    if (reason === "unreadable output")
      command.lstat.mockRejectedValueOnce(fsError("EACCES"));
    if (reason === "retained process") command.cleanupResources.push("ibtool");

    await expect(compileIbtoolFixture(source, output)).rejects.toHaveProperty(
      "cause",
      exit,
    );
    expect(command.exec).toHaveBeenCalledTimes(1);
  },
);

it("preserves both compiler failures and stops after the second attempt", async () => {
  const first = compilerExit(255);
  const second = compilerExit(1, "<plist>retry diagnostic</plist>");
  command.exec.mockRejectedValueOnce(first).mockRejectedValueOnce(second);

  await expect(compileIbtoolFixture(source, output)).rejects.toMatchObject({
    message: expect.stringContaining("retry diagnostic"),
    cause: expect.objectContaining({ errors: [first, second] }),
  });
  expect(command.exec).toHaveBeenCalledTimes(2);
  expect(command.close).toHaveBeenCalledTimes(1);
});
