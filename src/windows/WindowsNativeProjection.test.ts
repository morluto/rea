import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  WindowsNativeProjectionError,
  projectWindowsNativeArtifact,
  type WindowsNativeProjectionEnvironment,
} from "./WindowsNativeProjection.js";

const user = "S-1-5-21-1-2-3-1001";
const exact = `O:${user}D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`;
const artifact = Buffer.from("projected image bytes");

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rea-projection-test-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const environment = (
  output: string | Error,
  overrides: Partial<WindowsNativeProjectionEnvironment> = {},
): WindowsNativeProjectionEnvironment & {
  readonly calls: { file: string; args: readonly string[]; env: unknown }[];
} => {
  const calls: { file: string; args: readonly string[]; env: unknown }[] = [];
  return {
    calls,
    execFileSync: (file, args, options) => {
      calls.push({ file, args, env: options.env });
      if (output instanceof Error) throw output;
      mkdirSync(
        join(
          options.env.REA_NATIVE_PROJECTION_ROOT ?? "",
          options.env.REA_NATIVE_PROJECTION_DIGEST ?? "",
        ),
        { recursive: true },
      );
      return output;
    },
    homedir: () => home,
    env: { SystemRoot: "C:\\Windows" },
    fs: nodeFs,
    ...overrides,
  };
};

const report = (sddl: string): string => `O:${user}\r\n${sddl}\r\n`;
const root = () => join(home, ".rea", "cache", "native", "windows");
const targetOf = (bytes: Buffer) =>
  join(root(), sha256Hex(bytes), "rea-windows-x64.node");

const refusals: readonly [string, string, string][] = [
  [
    "owner mismatch",
    `O:S-1-5-32-544D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`,
    "owner",
  ],
  [
    "missing protection",
    `O:${user}D:(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`,
    "protection",
  ],
  [
    "inherited only",
    `O:${user}D:AI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`,
    "protection",
  ],
  ["extra BA ace", `${exact}(A;OICI;FA;;;BA)`, "access"],
  ["extra BU ace", `${exact}(A;OICI;FA;;;BU)`, "access"],
  [
    "deny ace",
    `O:${user}D:P(D;OICI;FA;;;BU)(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`,
    "access",
  ],
  [
    "read-only rights",
    `O:${user}D:P(A;OICI;0x1200a9;;;${user})(A;OICI;FA;;;SY)`,
    "access",
  ],
  ["FR rights", `O:${user}D:P(A;OICI;FR;;;${user})(A;OICI;FA;;;SY)`, "access"],
  ["missing OICI", `O:${user}D:P(A;;FA;;;${user})(A;OICI;FA;;;SY)`, "access"],
  [
    "duplicated user",
    `O:${user}D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;${user})`,
    "access",
  ],
  ["missing SYSTEM", `O:${user}D:P(A;OICI;FA;;;${user})`, "access"],
  ["unparseable", "garbage", "output"],
  [
    "domain admins owner",
    `O:DAD:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`,
    "owner",
  ],
];

describe("private projection root verification", () => {
  it.each([exact, `O:${user}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${user})`])(
    "accepts the expected descriptor %s",
    (sddl) => {
      const target = projectWindowsNativeArtifact(
        artifact,
        environment(report(sddl)),
      );
      expect(target).toBe(targetOf(artifact));
      expect(readFileSync(target).equals(artifact)).toBe(true);
    },
  );

  it.each(refusals)("refuses %s without writing", (_name, sddl, check) => {
    const env = environment(report(sddl));
    let thrown: unknown;
    try {
      projectWindowsNativeArtifact(artifact, env);
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(WindowsNativeProjectionError);
    expect(thrown).toMatchObject({ check });
    expect(env.calls).toHaveLength(1);
    expect(() => readFileSync(targetOf(artifact))).toThrow(/ENOENT/u);
  });

  it("refuses a reported user that is not an owner token", () => {
    expect(() =>
      projectWindowsNativeArtifact(
        artifact,
        environment(`someone\n${exact}\n`),
      ),
    ).toThrow(expect.objectContaining({ check: "output" }));
  });

  it("compares abbreviated owner tokens as reported", () => {
    const sddl = "O:LAD:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)";
    expect(
      projectWindowsNativeArtifact(
        artifact,
        environment("O:LA\r\n" + sddl + "\r\n"),
      ),
    ).toBe(targetOf(artifact));
  });

  const failure = (facts: Record<string, unknown>) =>
    Object.assign(new Error("Command failed: " + "x".repeat(3000)), facts);

  it.each([
    [
      "nonzero exit",
      failure({ status: 1, stderr: "Access is denied" }),
      "powershell",
      "exited with code 1: Access is denied",
    ],
    [
      "timeout",
      failure({ code: "ETIMEDOUT", signal: "SIGTERM", stderr: "" }),
      "powershell",
      "timed out after 30 s",
    ],
    [
      "non-local profile",
      failure({ status: 4, stderr: "drive \\\\h Network" }),
      "filesystem",
      "exited with code 4",
    ],
    [
      "junctioned profile",
      failure({ status: 4, stderr: "reparse point: C:\\Users\\u\\.rea" }),
      "filesystem",
      "reparse point",
    ],
  ])("refuses a PowerShell %s", (_name, cause, check, reason) => {
    let thrown: unknown;
    try {
      projectWindowsNativeArtifact(artifact, environment(cause));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      check,
      retryable: check !== "filesystem",
    });
    expect((thrown as Error).message).toContain(reason);
    expect((thrown as Error).message.length).toBeLessThan(900);
  });

  it("bounds and trims PowerShell stderr in the reason", () => {
    expect(() =>
      projectWindowsNativeArtifact(
        artifact,
        environment(failure({ status: 1, stderr: ` ${"e".repeat(2000)} ` })),
      ),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/e{500}(?!e)/u),
      }),
    );
  });

  it("silences PowerShell stderr and ignores stdin", () => {
    const seen: unknown[] = [];
    const env = environment(report(exact));
    projectWindowsNativeArtifact(artifact, {
      ...env,
      execFileSync: (file, args, options) => {
        seen.push(options.stdio);
        return env.execFileSync(file, args, options);
      },
    });
    expect(seen).toEqual(Array(2).fill(["ignore", "pipe", "pipe"]));
  });

  it("refuses when SystemRoot is missing", () => {
    expect(() =>
      projectWindowsNativeArtifact(
        artifact,
        environment(report(exact), { env: {} }),
      ),
    ).toThrow(expect.objectContaining({ check: "system-root" }));
  });

  it("passes the root and digest only through the child environment", () => {
    const env = environment(report(exact));
    projectWindowsNativeArtifact(artifact, env);
    const [call] = env.calls;
    expect(call?.file).toBe(
      join(
        "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
    );
    expect(call?.args.slice(0, 3)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    const script = Buffer.from(call?.args[3] ?? "", "base64").toString(
      "utf16le",
    );
    expect(script).not.toContain(home);
    expect(script).not.toContain(sha256Hex(artifact));
    expect(script).toContain("$env:REA_NATIVE_PROJECTION_ROOT");
    expect(script).toContain("$env:REA_NATIVE_PROJECTION_DIGEST");
    expect(call?.env).toMatchObject({
      REA_NATIVE_PROJECTION_ROOT: root(),
      REA_NATIVE_PROJECTION_DIGEST: sha256Hex(artifact),
    });
  });
});

describe("projection file ownership", () => {
  it("writes once, reuses identical bytes and replaces different bytes", () => {
    const env = environment(report(exact));
    const target = projectWindowsNativeArtifact(artifact, env);
    const written = readdirSync(join(target, ".."));
    expect(written).toEqual(["rea-windows-x64.node"]);
    expect(env.calls).toHaveLength(2);
    expect(projectWindowsNativeArtifact(artifact, env)).toBe(target);
    expect(env.calls).toHaveLength(3);
    writeFileSync(target, "tampered");
    expect(projectWindowsNativeArtifact(artifact, env)).toBe(target);
    expect(env.calls).toHaveLength(5);
    expect(readFileSync(target).equals(artifact)).toBe(true);
    expect(readdirSync(join(target, ".."))).toEqual(["rea-windows-x64.node"]);
  });

  it("sets the owner while only the temporary file exists", () => {
    const seen: string[][] = [];
    const base = environment(report(exact));
    const env = {
      ...base,
      execFileSync: (
        ...call: Parameters<WindowsNativeProjectionEnvironment["execFileSync"]>
      ) => {
        const output = base.execFileSync(...call);
        seen.push(readdirSync(join(root(), sha256Hex(artifact))));
        return output;
      },
    };
    projectWindowsNativeArtifact(artifact, env);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual([]);
    expect(seen[1]).toEqual([expect.stringMatching(/\.tmp$/u)]);
  });

  it("removes the temporary file when the rename fails", () => {
    const env = environment(report(exact), {
      fs: {
        ...nodeFs,
        renameSync: () => {
          throw new Error("target is mapped");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "write" }),
    );
    expect(readdirSync(join(targetOf(artifact), ".."))).toEqual([]);
  });

  it("accepts a rename failure when a concurrent start wrote identical bytes", () => {
    const env = environment(report(exact), {
      fs: {
        ...nodeFs,
        renameSync: (from, to) => {
          writeFileSync(to, artifact);
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
      },
    });
    expect(projectWindowsNativeArtifact(artifact, env)).toBe(
      targetOf(artifact),
    );
    expect(readdirSync(join(targetOf(artifact), ".."))).toEqual([
      "rea-windows-x64.node",
    ]);
  });

  it("keeps the original error when cleanup also fails", () => {
    const env = environment(report(exact), {
      fs: {
        ...nodeFs,
        renameSync: () => {
          throw new Error("target is mapped");
        },
        rmSync: () => {
          throw new Error("locked");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({
        check: "write",
        message: expect.stringContaining("target is mapped"),
      }),
    );
  });

  it("names the leftover temporary file when only cleanup fails", () => {
    const env = environment(report(exact), {
      fs: {
        ...nodeFs,
        rmSync: () => {
          throw new Error("locked");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({
        check: "write",
        message: expect.stringContaining(".tmp"),
      }),
    );
  });

  it("refuses when the readback differs", () => {
    const env = environment(report(exact), {
      fs: {
        ...nodeFs,
        renameSync: (from, to) => {
          nodeFs.renameSync(from, to);
          writeFileSync(to, "swapped");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "readback" }),
    );
  });

  it("reports a retryable failure when the second run fails", () => {
    const env = environment(report(exact));
    let runs = 0;
    expect(() =>
      projectWindowsNativeArtifact(artifact, {
        ...env,
        execFileSync: (file, args, options) => {
          if (++runs === 2)
            throw Object.assign(new Error("failed"), { status: 1 });
          return env.execFileSync(file, args, options);
        },
      }),
    ).toThrow(
      expect.objectContaining({ check: "powershell", retryable: true }),
    );
  });

  it("refuses when the digest directory was not created", () => {
    const env = environment(report(exact), {
      execFileSync: () => report(exact),
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "write" }),
    );
  });
});
