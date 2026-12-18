import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

import {
  quoteWindowsBatchToken,
  windowsBatchCommand,
  WindowsBatchCommandError,
} from "./WindowsBatchCommand.js";

const refusal = (value: string): WindowsBatchCommandError => {
  try {
    quoteWindowsBatchToken(value);
  } catch (cause) {
    if (cause instanceof WindowsBatchCommandError) return cause;
    throw cause;
  }
  throw new Error(`expected ${JSON.stringify(value)} to be refused`);
};

describe("quoteWindowsBatchToken", () => {
  it.each([
    "C:\\Users\\R&D",
    "caret^name",
    "bang!name",
    "pipe|name",
    "lt<name",
    "gt>name",
    "paren(name)",
    "100%",
    "percent%only",
    "%%",
  ])("quotes %s", (value) => {
    expect(quoteWindowsBatchToken(value)).toBe(`"${value}"`);
  });

  it.each(["%PATH%", "%%PATH%%", "a%b%c", "file%name%.txt"])(
    "refuses a percent expansion %s",
    (value) => {
      expect(refusal(value)).toMatchObject({ reason: "metacharacter" });
    },
  );

  it.each(['say "hi"', "line\n", "line\r", "nul\0"])(
    "refuses a quote or control character %s",
    (value) => {
      expect(refusal(value).reason).toBe("metacharacter");
    },
  );

  it("refuses an empty argument with its own reason", () => {
    expect(refusal("")).toMatchObject({
      reason: "empty",
      message: "Windows batch arguments cannot be empty",
    });
  });
});

const batchEnvironment = {
  SYSTEMROOT: "C:\\Windows",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
};

it("refuses a percent span that appears only after quoted tokens are joined", () => {
  expect(quoteWindowsBatchToken("%PATH:__REA_NO_MATCH__")).toBe(
    '"%PATH:__REA_NO_MATCH__"',
  );
  expect(quoteWindowsBatchToken("=ignored%")).toBe('"=ignored%"');
  expect(() =>
    windowsBatchCommand({
      environment: batchEnvironment,
      batchPath: "C:\\tools\\tool.cmd",
      arguments: ["%PATH:__REA_NO_MATCH__", "=ignored%"],
    }),
  ).toThrow(WindowsBatchCommandError);
});

it("keeps a trailing percent when the following token has none", () => {
  expect(
    windowsBatchCommand({
      environment: batchEnvironment,
      batchPath: "C:\\tools\\tool.cmd",
      arguments: ["100%", "done"],
    }).arguments.at(-1),
  ).toBe(`""C:\\tools\\tool.cmd" "100%" "done""`);
});

it.skipIf(process.platform !== "win32")(
  "cmd.exe receives an ampersand path as one argument",
  async () => {
    const invocation = windowsBatchCommand({
      environment: process.env,
      batchPath: process.execPath,
      arguments: [
        "-e",
        "process.stdout.write(process.argv[1])",
        "C:\\Users\\R&D",
      ],
    });
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(invocation.command, [...invocation.arguments], {
        windowsVerbatimArguments: true,
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("cmd.exe did not exit"));
      }, 10_000);
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`exit ${String(code)}: ${err}`));
      });
    });
    expect(output).toBe("C:\\Users\\R&D");
  },
);
