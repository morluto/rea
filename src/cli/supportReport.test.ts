import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { confirm } from "@clack/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../tests/support/workspace/workspaceFixture.js";
import { supportReportSchema } from "../domain/supportReport.js";
import { CLI_COMMAND_REGISTRATIONS } from "./cliCommandRegistrations.js";
import { parseCliOutputArguments } from "./cliOutput.js";
import { createCliResultOutput } from "./cliResultOutput.js";
import { createCliShell } from "./cliShell.js";

vi.mock("@clack/prompts", { spy: true });

let workspace: TestWorkspace;
const originalExitCode = process.exitCode;

beforeEach(async () => {
  workspace = await createTestWorkspace("rea-cli-support-report-");
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  await removeTestWorkspace(workspace.root);
});

const run = async (
  options: string[],
  onPreview?: () => void,
  terminal = false,
) => {
  const argv = ["support-report", "--json", ...options];
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (chunk.length > 0) onPreview?.();
      chunks.push(chunk.toString("utf8"));
      done();
    },
  });
  if (terminal) Object.defineProperty(destination, "isTTY", { value: true });
  const registration = CLI_COMMAND_REGISTRATIONS.setup;
  const output = createCliResultOutput(
    parseCliOutputArguments(argv),
    destination,
  );
  const cli = createCliShell({
    selectedEnvironment: {
      ...workspace.environment,
      USERPROFILE: workspace.home,
      ARBITRARY: "private-configuration",
    },
    registrations: [{ registration, module: await registration.load() }],
    resultOutput: output,
  });
  const errors: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    errors.push(String(chunk));
    return true;
  });
  await cli.serve(argv, {
    stdout: (chunk) => chunks.push(chunk),
    exit: (code) => {
      process.exitCode = code;
    },
  });
  await output?.finish();
  const json = chunks.join("");
  expect(json).not.toContain("private-configuration");
  expect(json).not.toContain("rea-cli-support-report-");
  return {
    report: supportReportSchema.parse(JSON.parse(json)),
    errors: errors.join(""),
  };
};

it("registers support-report and previews only explicitly selected checks", async () => {
  const { report } = await run([
    "--provider",
    "ida",
    "--provider",
    "binary-ninja",
  ]);
  expect(report.requested_checks).toEqual({
    clients: [],
    providers: ["ida", "binary-ninja"],
    skill: false,
  });
  expect(report.checks.providers?.map(({ id }) => id)).toEqual([
    "ida",
    "binary-ninja",
  ]);
  expect(report.checks.clients).toBeUndefined();
  expect(report.checks.skill).toBeUndefined();
});

it.each(["--yes", "-y"])(
  "previews the exact document before saving with %s",
  async (flag) => {
    const path = workspace.path("support report.json");
    const observed: boolean[] = [];
    const { report } = await run(["--out", path, flag], () =>
      observed.push(existsSync(path)),
    );
    expect(observed).toContain(false);
    expect(observed).not.toContain(true);
    expect(report.checks).toEqual({});
    expect(await readFile(path, "utf8")).toBe(
      JSON.stringify(report, null, 2) + "\n",
    );
  },
);

it("refuses a non-interactive write without --yes after preview", async () => {
  const path = workspace.path("report.json");
  const { report, errors } = await run(["--out", path]);
  expect(report.checks).toEqual({});
  expect(errors).toContain("--yes");
  expect(process.exitCode).toBe(1);
  expect(existsSync(path)).toBe(false);
});

it.each([true, false])(
  "asks after preview and respects interactive approval %s",
  async (approved) => {
    const path = workspace.path("interactive.json");
    const events: string[] = [];
    const streams = [process.stdin, process.stderr].map((stream) => ({
      stream,
      tty: Object.getOwnPropertyDescriptor(stream, "isTTY"),
    }));
    try {
      for (const { stream } of streams)
        Object.defineProperty(stream, "isTTY", {
          value: true,
          configurable: true,
        });
      vi.mocked(confirm).mockImplementationOnce(async () => {
        events.push("prompt");
        expect(existsSync(path)).toBe(false);
        return approved;
      });
      await run(["--out", path], () => events.push("preview"), true);
      expect(events[0]).toBe("preview");
      expect(events.at(-1)).toBe("prompt");
      expect(existsSync(path)).toBe(approved);
    } finally {
      for (const { stream, tty } of streams) {
        if (tty === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", tty);
      }
    }
  },
);

it("leaves an existing file untouched even with approval", async () => {
  const path = await workspace.write("report.json", "original");
  const { errors } = await run(["--out", path, "--yes"]);
  expect(errors).toContain("new filename");
  expect(process.exitCode).toBe(1);
  expect(await readFile(path, "utf8")).toBe("original");
});
