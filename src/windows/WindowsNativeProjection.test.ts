import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { windowsNativeArtifactFixture } from "../../tests/fixtures/windowsNativeArtifact.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  createWindowsNativeAuthorityCache,
  loadWindowsNativeAuthority,
} from "./WindowsNativeLoader.js";
import {
  WindowsNativeProjectionError,
  projectWindowsNativeArtifact,
  type WindowsNativeProjectionEnvironment,
} from "./WindowsNativeProjection.js";

const user = "S-1-5-21-1-2-3-1001";
const exact = `O:${user}D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`;
const image = `O:${user}D:P(A;;FA;;;${user})(A;;FA;;;SY)`;
const artifact = Buffer.from("projected image bytes");

let home: string;

beforeEach(async () => {
  home = await createTestTempDirectory("rea-projection-test-");
});

const environment = (
  output: string | Error | ((file: string | undefined) => string),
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
      return typeof output === "function"
        ? output(options.env.REA_NATIVE_PROJECTION_FILE)
        : output;
    },
    homedir: () => home,
    env: { SystemRoot: "C:\\Windows" },
    fs: nodeFs,
    ...overrides,
  };
};

const report =
  (folder = exact, digest = exact, file = image, owner = user) =>
  (name: string | undefined): string =>
    [`O:${owner}`, folder, digest, ...(name ? [file] : []), ""].join("\r\n");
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

  it("refuses root-only evidence even when the cached bytes match", () => {
    const target = targetOf(artifact);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, artifact);
    const env = environment(`O:${user}\r\n${exact}\r\n`);
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "output" }),
    );
    expect(readFileSync(target).equals(artifact)).toBe(true);
  });

  it.each([
    ["digest owner", exact.replace(user, "BA"), image, "owner"],
    ["digest grants", `${exact}(A;OICI;FA;;;BU)`, image, "access"],
    ["digest inheritance", exact.replace("D:P", "D:"), image, "protection"],
    ["image grants", exact, `${image}(A;;FA;;;BU)`, "access"],
    ["image inheritance", exact, image.replace("D:P", "D:"), "protection"],
    ["image owner", exact, image.replace(user, "BA"), "owner"],
    ["image directory flags", exact, exact, "access"],
    ["missing image", exact, "", "output"],
  ])("refuses cached %s before reading bytes", (_, digest, file, check) => {
    const target = targetOf(artifact);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, artifact);
    const env = environment(report(exact, digest, file), {
      fs: {
        ...nodeFs,
        readFileSync: () => {
          throw new Error("unverified read");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check, retryable: false }),
    );
    expect(readFileSync(target).equals(artifact)).toBe(true);
  });

  it("refuses a reported user that is not an owner token", () => {
    expect(() =>
      projectWindowsNativeArtifact(
        artifact,
        environment(`someone\n${exact}\n${exact}\n`),
      ),
    ).toThrow(expect.objectContaining({ check: "output" }));
  });

  it.each(["SY", "S-1-5-18"])(
    "accepts one protected grant when SYSTEM is the owner (%s)",
    (owner) => {
      const folder = `O:${owner}D:P(A;OICI;FA;;;${owner})`;
      const file = `O:${owner}D:PAI(A;;FA;;;${owner})`;
      const env = environment(report(folder, folder, file, owner));
      const target = projectWindowsNativeArtifact(artifact, env);
      expect(target).toBe(targetOf(artifact));
      expect(readFileSync(target).equals(artifact)).toBe(true);
    },
  );

  it.each([
    ["unprotected folder", "O:SYD:AI(A;OICI;FA;;;SY)", "protection"],
    ["unrelated grant", "O:SYD:P(A;OICI;FA;;;BA)", "access"],
    ["additional grant", "O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", "access"],
    ["wrong owner", "O:BAD:P(A;OICI;FA;;;SY)", "owner"],
    [
      "duplicate SYSTEM grant",
      "O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;SY)",
      "access",
    ],
  ])("refuses a SYSTEM projection with %s", (_name, digest, check) => {
    const folder = "O:SYD:P(A;OICI;FA;;;SY)";
    const env = environment(
      report(folder, digest, "O:SYD:P(A;;FA;;;SY)", "SY"),
    );
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check }),
    );
    expect(env.calls).toHaveLength(1);
  });

  it("compares abbreviated owner tokens as reported", () => {
    const sddl = "O:LAD:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)";
    const file = "O:LAD:P(A;;FA;;;LA)(A;;FA;;;SY)";
    const env = environment(report(sddl, sddl, file, "LA"));
    expect(projectWindowsNativeArtifact(artifact, env)).toBe(
      targetOf(artifact),
    );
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
      "foreign owner",
      failure({ status: 5, stderr: "unverified owner" }),
      "owner",
      "unverified owner",
    ],
    [
      "unrelated directory entry",
      failure({ status: 6, stderr: "cannot propagate permissions" }),
      "access",
      "cannot propagate permissions",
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
      retryable: check === "powershell",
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
    const env = environment(report());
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
        environment(report(), { env: {} }),
      ),
    ).toThrow(expect.objectContaining({ check: "system-root" }));
  });

  it("passes the root and digest only through the child environment", () => {
    const env = environment(report());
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
    const env = environment(report());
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

  it("selects only the exclusive temporary image before publication", () => {
    const seen: string[][] = [];
    const base = environment(report());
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
    expect(base.calls[0]?.env).toMatchObject({
      REA_NATIVE_PROJECTION_FILE: "",
    });
    expect(base.calls[1]?.env).toMatchObject({
      REA_NATIVE_PROJECTION_FILE: seen[1]?.[0],
    });
  });

  it("cleans up an unverified temporary image without publishing it", () => {
    const env = environment(report(exact, exact, `${image}(A;;FA;;;BU)`));
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "access" }),
    );
    expect(readdirSync(join(targetOf(artifact), ".."))).toEqual([]);
  });

  it("leaves a hard-linked caller file untouched", () => {
    const target = targetOf(artifact);
    const caller = join(home, "caller");
    writeFileSync(caller, "unrelated");
    mkdirSync(join(target, ".."), { recursive: true });
    nodeFs.linkSync(caller, target);
    const env = environment(report());
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "filesystem" }),
    );
    expect(env.calls).toHaveLength(0);
    expect(readFileSync(caller, "utf8")).toBe("unrelated");
    expect(nodeFs.statSync(caller).nlink).toBe(2);
  });

  it("does not remove a path it could not create exclusively", () => {
    const env = environment(report(), {
      fs: {
        ...nodeFs,
        openSync: (path) => {
          writeFileSync(path, "other writer");
          throw Object.assign(new Error("already exists"), { code: "EEXIST" });
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "write" }),
    );
    const directory = join(targetOf(artifact), "..");
    const entries = readdirSync(directory);
    expect(entries).toHaveLength(1);
    expect(readFileSync(join(directory, entries[0] ?? ""), "utf8")).toBe(
      "other writer",
    );
  });

  it("removes the temporary file when the rename fails", () => {
    const env = environment(report(), {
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
    const env = environment(report(), {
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

  it("requires private access on the winner of a concurrent rename", () => {
    const env = environment((name) => {
      const file = name === "rea-windows-x64.node" ? "" : image;
      return report(exact, exact, file)(name);
    });
    const raced = {
      ...env,
      fs: {
        ...nodeFs,
        renameSync: (_: nodeFs.PathLike, to: nodeFs.PathLike) => {
          writeFileSync(to, artifact);
          throw new Error("target is mapped");
        },
      },
    };
    expect(() => projectWindowsNativeArtifact(artifact, raced)).toThrow(
      expect.objectContaining({ check: "output" }),
    );
    expect(readdirSync(join(targetOf(artifact), ".."))).toEqual([
      "rea-windows-x64.node",
    ]);
  });

  it("refuses when the readback differs", () => {
    const env = environment(report(), {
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
    const env = environment(report());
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
    const env = environment(report(), {
      execFileSync: () => report()(undefined),
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ check: "write" }),
    );
  });
});

describe("projection cleanup retry", () => {
  it("keeps the authority cache retryable until a refused folder can be verified and cleaned", () => {
    const { bytes, manifest } = windowsNativeArtifactFixture();
    const target = targetOf(bytes);
    const removals: string[] = [];
    const loads: string[] = [];
    let refused = false;
    const env = environment(
      (name) => report(refused ? exact.replace(user, "SY") : exact)(name),
      {
        fs: {
          ...nodeFs,
          renameSync: () => {
            writeFileSync(target, bytes);
            throw new Error("target already exists");
          },
          rmSync: (path, options) => {
            removals.push(String(path));
            if (removals.length === 1) throw new Error("locked");
            nodeFs.rmSync(path, options);
          },
        },
      },
    );
    const authority = createWindowsNativeAuthorityCache(() =>
      loadWindowsNativeAuthority({
        platform: "win32",
        architecture: "x64",
        nodeApiVersion: "8",
        packageVersion: manifest.packageVersion,
        readManifest: () => manifest,
        readArtifact: () => bytes,
        projectArtifact: (input) => projectWindowsNativeArtifact(input, env),
        loadArtifact: (path) => {
          loads.push(path);
          throw new Error("stop at the load boundary");
        },
      }),
    );
    expect(authority()).toMatchObject({
      failureStage: "projection",
      retryable: true,
      reason: expect.stringContaining("locked"),
    });
    const temporary = removals[0]!;
    refused = true;
    const denied = authority();
    expect(denied).toMatchObject({
      failureStage: "projection",
      reason: expect.stringContaining("failed check: owner"),
    });
    expect(removals).toEqual([temporary]);
    expect(readFileSync(temporary).equals(bytes)).toBe(true);
    expect(loads).toEqual([]);
    refused = false;
    const retried = authority();
    expect(removals).toEqual([temporary, temporary]);
    expect(nodeFs.existsSync(temporary)).toBe(false);
    expect(denied).toHaveProperty("retryable", true);
    expect(retried).toMatchObject({ failureStage: "load" });
    expect(authority()).toBe(retried);
    expect(loads).toEqual([target]);
  });

  it("reports both failures and retries only the outstanding removal before writing again", () => {
    const mapped = new Error("target is mapped");
    const locked = new Error("locked");
    const removals: string[] = [];
    const target = targetOf(artifact);
    const env = environment(report(), {
      fs: {
        ...nodeFs,
        renameSync: () => {
          throw mapped;
        },
        rmSync: (path) => {
          removals.push(String(path));
          throw locked;
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({
        check: "write",
        retryable: true,
        message: expect.stringMatching(/target is mapped.*\.tmp.*locked/u),
        cause: expect.objectContaining({ errors: [mapped, locked] }),
      }),
    );
    const [temporary] = removals;
    if (!temporary) throw new Error("Expected a temporary image");
    expect(readFileSync(temporary).equals(artifact)).toBe(true);
    const other = `${target}.other.tmp`;
    writeFileSync(other, "other writer");
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({ message: expect.stringContaining(temporary) }),
    );
    expect(removals).toEqual([temporary, temporary]);
    expect(projectWindowsNativeArtifact(artifact, environment(report()))).toBe(
      target,
    );
    expect(readFileSync(target).equals(artifact)).toBe(true);
    expect(nodeFs.existsSync(temporary)).toBe(false);
    expect(readFileSync(other, "utf8")).toBe("other writer");
  });

  it.each(["unchanged", "replaced", "gone"] as const)(
    "settles pending cleanup before accepting a concurrent winner when the temporary image is %s",
    (state) => {
      const target = targetOf(artifact);
      const blocked = environment(report(), {
        fs: {
          ...nodeFs,
          renameSync: (_, to) => {
            writeFileSync(to, artifact);
            throw new Error("target is mapped");
          },
          rmSync: () => {
            throw new Error("locked");
          },
        },
      });
      expect(() => projectWindowsNativeArtifact(artifact, blocked)).toThrow(
        expect.objectContaining({
          check: "write",
          message: expect.stringMatching(/\.tmp.*locked/u),
        }),
      );
      const directory = join(target, "..");
      const name = readdirSync(directory).find((file) => file.endsWith(".tmp"));
      if (!name) throw new Error("Expected a temporary image");
      const temporary = join(directory, name);
      if (state === "replaced") {
        nodeFs.renameSync(temporary, `${temporary}.moved`);
        writeFileSync(temporary, "other writer");
      }
      if (state === "gone") nodeFs.unlinkSync(temporary);
      const retry = environment(report());
      expect(projectWindowsNativeArtifact(artifact, retry)).toBe(target);
      if (state === "replaced")
        expect(readFileSync(temporary, "utf8")).toBe("other writer");
      else expect(nodeFs.existsSync(temporary)).toBe(false);
      writeFileSync(temporary, "new owner");
      expect(projectWindowsNativeArtifact(artifact, retry)).toBe(target);
      expect(readFileSync(temporary, "utf8")).toBe("new owner");
    },
  );

  it("preserves a failed owner check when cleanup also fails", () => {
    const env = environment(report(exact, exact, image.replace(user, "SY")), {
      fs: {
        ...nodeFs,
        rmSync: () => {
          throw new Error("locked");
        },
      },
    });
    expect(() => projectWindowsNativeArtifact(artifact, env)).toThrow(
      expect.objectContaining({
        check: "owner",
        retryable: true,
        message: expect.stringMatching(/\.tmp.*locked/u),
      }),
    );
    expect(projectWindowsNativeArtifact(artifact, environment(report()))).toBe(
      targetOf(artifact),
    );
    expect(readdirSync(join(targetOf(artifact), ".."))).toEqual([
      "rea-windows-x64.node",
    ]);
  });
});
