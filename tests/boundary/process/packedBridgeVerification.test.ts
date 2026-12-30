import { execFile } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import {
  createPackageVerifierCommands,
  type PackageVerifierCommands,
} from "../../../scripts/lib/verify-package-commands.mjs";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { verifyPackedBridge } from "../../../scripts/verify-packed-bridge.mjs";
import {
  PrivateRuntimeRoot,
  privateRuntimeRootCapability,
} from "../../../src/process/PrivateRuntimeRoot.js";
import { GHIDRA_BRIDGE_SOURCES } from "../../../src/ghidra/GhidraBridgeSources.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const exec = promisify(execFile);
const hopper = "package/bridge/hopper_bridge.py";
const hexRays = "package/bridge/ida/hexrays_queries.py";
const binaryNinja = "package/bridge/binaryninja/rea_binaryninja_bridge.py";
const pythonSources = [hopper, hexRays, binaryNinja];
const packedFiles = [
  ...pythonSources,
  "package/bridge/cutter/rea_bridge.py",
  "package/bridge/agentenv/capture.py",
  "package/bridge/agentenv/computer.py",
  "package/bridge/agentenv/solve.py",
  "package/bridge/agentenv/solve_cleanup.py",
  ...Object.values(GHIDRA_BRIDGE_SOURCES).map(
    (name) => `package/bridge/ghidra/${name}`,
  ),
];
const validSource =
  '# Unicode source: 雨\nraise RuntimeError("Packed source must never execute")\n';

const expectedPythonCommandFailure = (diagnostic: string | RegExp) => ({
  name: "VerifierCommandExitError",
  code: 1,
  snapshot: {
    stderr: {
      text:
        typeof diagnostic === "string"
          ? expect.stringContaining(diagnostic)
          : expect.stringMatching(diagnostic),
    },
  },
});

async function fixture(
  source: string = validSource,
  omitHopper = false,
  sourceMember = hopper,
) {
  const scratch = await createTestWorkspace("rea-packed-bridge-");
  const directory = scratch.root;
  let commands: PackageVerifierCommands | undefined;
  onTestFinished(() =>
    commands === undefined ? removeTestWorkspace(directory) : commands.close(),
  );
  commands = await createPackageVerifierCommands({
    workspace: { path: directory, close: () => removeTestWorkspace(directory) },
  });
  const staging = join(directory, "source");
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  for (const member of packedFiles) {
    if (omitHopper && member === hopper) continue;
    const path = join(staging, member);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, member === sourceMember ? source : "fixture\n");
  }
  const tarball = join(directory, "packed bridges.tgz");
  await exec("tar", ["-czf", tarball, "-C", staging, "package"]);
  return { workspace, tarball, packedFiles, commands };
}

it("parses packed Python without executing it or extracting archive members", async () => {
  const input = await fixture();
  const sentinel = join(input.workspace, "caller-owned.txt");
  await writeFile(sentinel, "preserved\n");
  const command = vi.spyOn(input.commands, "exec");
  await verifyPackedBridge(input);
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0]?.[1].slice(4)).toEqual([
    input.tarball,
    ...pythonSources,
  ]);
  expect(await readdir(input.workspace)).toEqual(["caller-owned.txt"]);
  expect(await readFile(sentinel, "utf8")).toBe("preserved\n");
});

it.each(["cwd", "pythonpath", "sitecustomize"] as const)(
  "rejects invalid packed Binary Ninja Python without importing ambient %s code",
  async (kind) => {
    const input = await fixture("def broken(:\n", false, binaryNinja);
    const modules = join(input.workspace, "local modules");
    await mkdir(modules);
    const marker = join(input.workspace, "ambient-import-executed.txt");
    const moduleSource = [
      "import os",
      "from pathlib import Path",
      "Path(os.environ['REA_PACKED_IMPORT_MARKER']).write_text('executed')",
      ...(kind === "sitecustomize"
        ? ["import ast", "ast.parse = lambda *args, **kwargs: None"]
        : ["def parse(*args, **kwargs): return None"]),
    ].join("\n");
    await writeFile(
      join(modules, kind === "sitecustomize" ? "sitecustomize.py" : "ast.py"),
      moduleSource,
    );
    const verifier = new URL(
      "../../../scripts/verify-packed-bridge.mjs",
      import.meta.url,
    ).href;
    const result = await exec(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { verifyPackedBridge } from ${JSON.stringify(verifier)};
import { createPackageVerifierCommands } from ${JSON.stringify(new URL("../../../scripts/lib/verify-package-commands.mjs", import.meta.url).href)};
import { withVerifierCleanup } from ${JSON.stringify(new URL("../../../scripts/lib/verifier-cleanup.mjs", import.meta.url).href)};
import { PrivateRuntimeRoot } from ${JSON.stringify(new URL("../../../dist/process/PrivateRuntimeRoot.js", import.meta.url).href)};
const root = await PrivateRuntimeRoot.create({ prefix: "rea-packed-python-command-" });
let commands;
await withVerifierCleanup(async () => {
commands = await createPackageVerifierCommands({ workspace: root });
try {
  await verifyPackedBridge({ ...JSON.parse(process.env.REA_PACKED_VERIFY_INPUT), commands });
  console.log(JSON.stringify({ accepted: true }));
} catch (error) {
  console.log(JSON.stringify({ accepted: false, name: error.name, code: error.code, stderr: error.snapshot?.stderr?.text }));
}
}, [() => commands === undefined ? root.close() : commands.close()]);`,
      ],
      {
        cwd: kind === "cwd" ? modules : input.workspace,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => name.toLowerCase() !== "pythonpath",
            ),
          ),
          PYTHONPATH: kind === "cwd" ? "" : modules,
          REA_PACKED_IMPORT_MARKER: marker,
          REA_PACKED_VERIFY_INPUT: JSON.stringify({
            tarball: input.tarball,
            packedFiles: input.packedFiles,
          }),
        },
      },
    );
    const observation = z
      .object({
        accepted: z.boolean(),
        name: z.string().optional(),
        code: z.number().optional(),
        stderr: z.string().optional(),
      })
      .parse(JSON.parse(result.stdout));
    expect(observation).toMatchObject({
      accepted: false,
      name: "VerifierCommandExitError",
      code: 1,
      stderr: expect.stringContaining("SyntaxError"),
    });
    expect(observation.stderr).toContain(binaryNinja);
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("rejects each omitted required bridge before parsing the archive", async () => {
  const input = await fixture();
  for (const member of packedFiles)
    await expect(
      verifyPackedBridge({
        ...input,
        tarball: join(input.workspace, "missing.tgz"),
        packedFiles: packedFiles.filter((path) => path !== member),
      }),
    ).rejects.toThrow(`package omitted ${member}`);
  expect(await readdir(input.workspace)).toEqual([]);
});

it("rejects a missing actual Python member even when the listing advertises it", async () => {
  const input = await fixture(validSource, true);
  await expect(verifyPackedBridge(input)).rejects.toMatchObject(
    expectedPythonCommandFailure(hopper),
  );
  expect(await readdir(input.workspace)).toEqual([]);
});

it("parses only the last packed Python sources across unrelated entries", async () => {
  const input = await fixture();
  await exec("python3", [
    "-I",
    "-S",
    "-c",
    [
      "import io, sys, tarfile",
      "first, second = sys.argv[2:]",
      "valid, invalid = b'pass\\n', b'def broken(:\\n'",
      "with tarfile.open(sys.argv[1], 'w:gz') as archive:",
      "    for path, data in [(first, invalid), (second, valid), (first, valid), (second, invalid)]:",
      "        archive.addfile(tarfile.TarInfo('package/' + 'nested/' * 20 + path))",
      "        member = tarfile.TarInfo(path)",
      "        member.size = len(data)",
      "        archive.addfile(member, io.BytesIO(data))",
    ].join("\n"),
    input.tarball,
    hopper,
    hexRays,
  ]);
  const result = verifyPackedBridge(input);
  await expect(result).rejects.toMatchObject(
    expectedPythonCommandFailure(hexRays),
  );
  await expect(result).rejects.toMatchObject(
    expectedPythonCommandFailure("SyntaxError"),
  );
});

it.each([hopper, hexRays])(
  "reports invalid packed Python syntax in %s",
  async (member) => {
    const input = await fixture("def broken(:\n", false, member);
    const result = verifyPackedBridge(input);
    await expect(result).rejects.toMatchObject(
      expectedPythonCommandFailure(member),
    );
    await expect(result).rejects.toMatchObject(
      expectedPythonCommandFailure("SyntaxError"),
    );
    expect(await readdir(input.workspace)).toEqual([]);
  },
);

it.each(["valid", "invalid"] as const)(
  "parses %s source under an owned private root and preserves owner cleanup",
  async (kind) => {
    expect(privateRuntimeRootCapability(process.platform).available).toBe(true);
    const input = await fixture(
      kind === "valid" ? validSource : "def broken(:\n",
    );
    const root = await PrivateRuntimeRoot.create({
      prefix: "rea-packed-bridge-lease-",
    });
    let commands: PackageVerifierCommands | undefined;
    await withVerifierCleanup(async () => {
      commands = await createPackageVerifierCommands({ workspace: root });
      const pack = join(root.path, "pack");
      await mkdir(pack);
      const tarball = join(pack, "packed bridges.tgz");
      await copyFile(input.tarball, tarball);
      const parsed = verifyPackedBridge({ tarball, packedFiles, commands });
      if (kind === "valid") await parsed;
      else
        await expect(parsed).rejects.toMatchObject(
          expectedPythonCommandFailure("SyntaxError"),
        );
      expect(await readdir(root.path)).toEqual(["pack"]);
      expect(
        Buffer.compare(await readFile(tarball), await readFile(input.tarball)),
      ).toBe(0);
    }, [() => (commands === undefined ? root.close() : commands.close())]);
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each([
  { kind: "symlink", duplicate: false },
  { kind: "hardlink", duplicate: false },
  { kind: "directory", duplicate: false },
  { kind: "symlink", duplicate: true },
])(
  "rejects a final $kind Python member without following it (duplicate=$duplicate)",
  async ({ kind, duplicate }) => {
    const input = await fixture();
    await exec("python3", [
      "-I",
      "-S",
      "-c",
      [
        "import io, sys, tarfile",
        "with tarfile.open(sys.argv[1], 'w:gz') as archive:",
        "    target = tarfile.TarInfo('package/bridge/target.py')",
        "    target.size = 5",
        "    archive.addfile(target, io.BytesIO(b'pass\\n'))",
        "    if sys.argv[4] == 'true':",
        "        original = tarfile.TarInfo(sys.argv[2])",
        "        original.size = 5",
        "        archive.addfile(original, io.BytesIO(b'pass\\n'))",
        "    member = tarfile.TarInfo(sys.argv[2])",
        "    member.type = {'symlink': tarfile.SYMTYPE, 'hardlink': tarfile.LNKTYPE, 'directory': tarfile.DIRTYPE}[sys.argv[3]]",
        "    member.linkname = 'target.py' if sys.argv[3] == 'symlink' else target.name",
        "    archive.addfile(member)",
      ].join("\n"),
      input.tarball,
      hopper,
      kind,
      String(duplicate),
    ]);
    await expect(verifyPackedBridge(input)).rejects.toMatchObject(
      expectedPythonCommandFailure(`${hopper} is not a regular file`),
    );
    expect(await readdir(input.workspace)).toEqual([]);
  },
);

it("rejects malformed archives without writing to the caller's workspace", async () => {
  const input = await fixture();
  await writeFile(input.tarball, "not a tar archive\n");
  await expect(verifyPackedBridge(input)).rejects.toMatchObject(
    expectedPythonCommandFailure("ReadError"),
  );
  expect(await readdir(input.workspace)).toEqual([]);
});
