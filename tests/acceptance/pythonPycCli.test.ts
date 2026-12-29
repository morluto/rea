import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { pythonPycSchema } from "../../src/domain/python/pythonPyc.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { PYTHON_PYC_TOOL_CONTRACTS } from "../../src/contracts/python/pythonPycToolContracts.js";
import {
  marshalInt32,
  pythonPycFixture,
  pythonPycHeader,
  pythonPycWithCode,
  signedInt64Constants,
} from "../../src/python/PythonPyc.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI resolves relative inputs and exposes parser controls. MCP checks advertised schemas, malformed integers and historical field validation.

const completePycEvidenceSchema = contractNamed(
  PYTHON_PYC_TOOL_CONTRACTS,
  "inspect_python_pyc",
).outputSchema.safeExtend({ normalized_result: pythonPycSchema });

cliTest(
  "preserves signed constants across relative CLI paths and absolute stdio MCP paths",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-python-pyc-cli-rel-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const [version, bytes] of [
      [
        "3.7",
        pythonPycWithCode(3394, "py37", {
          flags: 0,
          consts: [
            ...signedInt64Constants(),
            Buffer.from([0x69, 0xd6, 0xff, 0xff, 0xff]),
          ],
        }),
      ],
      [
        "3.12",
        pythonPycWithCode(3531, "py311", {
          consts: [...signedInt64Constants(), marshalInt32(-42)],
        }),
      ],
    ] as const) {
      const path = join(root, version + ".pyc");
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-python-pyc", version + ".pyc", "--json"],
        cwd: root,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = completePycEvidenceSchema.parse(result.json);
      expect(evidence.normalized_result.header.python_version).toBe(version);
      const response = await call("inspect_python_pyc", { path });
      expect(response.isError).not.toBe(true);
      completePycEvidenceSchema.parse(response.structuredContent);
      expectCliMcpEvidenceParity(
        result.json,
        response.structuredContent,
        version + ".pyc",
      );
      expect(evidence.subject?.local_path).toBe(path);
      expect(evidence.normalized_result.artifact).toMatchObject({
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      expect(evidence.normalized_result.code_objects[0]).toMatchObject({
        ...(version === "3.7" ? { flags: 0 } : {}),
        consts: [
          { kind: "int", bits: 6, value: "42" },
          { kind: "int", bits: 1, value: "-1" },
          { kind: "int", bits: 64, value: "-9223372036854775808" },
          { kind: "int", bits: 63, value: "9223372036854775807" },
          { kind: "int", bits: 6, value: "-42" },
        ],
      });
    }
  },
);

cliTest.skipIf(process.platform === "win32")(
  "reads the file the symlink path names, not its lexical sibling",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-python-pyc-cli-link-");
    const target = join(root, "target");
    await mkdir(join(target, "child"), { recursive: true });
    await writeFile(join(target, "sample.pyc"), pythonPycFixture("py37"));
    await writeFile(join(root, "sample.pyc"), pythonPycFixture("py311"));
    await symlink(join(target, "child"), join(root, "link"));
    const result = await cli.run({
      arguments: ["inspect-python-pyc", "link/../sample.pyc", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completePycEvidenceSchema.parse(result.json);
    expect(evidence.normalized_result.header.python_version).toBe("3.7");
    expect(evidence.subject?.local_path).toBe(`${root}/link/../sample.pyc`);
  },
);

cliTest(
  "reports a known pyc header truncated after its magic",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-python-pyc-cli-bad-");
    const path = join(root, "broken.pyc");
    await writeFile(path, pythonPycHeader(3531).subarray(0, 8));
    const result = await cli.run({
      arguments: ["inspect-python-pyc", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_python_pyc",
        failure_kind: "truncated",
        format: "python-pyc",
        offset: 0,
        field: "header",
        available_bytes: 8,
        required_bytes: 16,
        reason: expect.stringContaining("shorter than a 16-byte CPython"),
      },
    });
    expect(result.json).not.toHaveProperty("normalized_result");
  },
);

cliTest(
  "reports the pyc parser allowance that stopped inspection",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-pyc-parser-budget-");
    const path = join(directory, "limits.pyc");
    const name = Buffer.alloc(1000, 0x61);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(name.length);
    const namesObject = Buffer.concat([
      Buffer.from([0x29, 101, 0x61 | 0x80]),
      size,
      name,
      ...Array.from({ length: 100 }, () => Buffer.from([0x72, 0, 0, 0, 0])),
    ]);
    const bytes = pythonPycWithCode(3531, "py311", { namesObject });
    await writeFile(path, bytes);

    for (const [flag, field, boundary, maximum, resource] of [
      ["--max-depth", "max_depth", "max_depth", 1, "capacity"],
      [
        "--max-file-bytes",
        "max_file_bytes",
        "reported_string_bytes",
        bytes.length,
        "memory",
      ],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "inspect-python-pyc",
          path,
          flag,
          String(maximum),
          "--json",
        ],
      });
      expect(result.exitCode).toBe(1);
      expect.soft(result.json, flag).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          resource,
          reported_limits: { boundary, maximum },
          limit: { parameter: field, effective_value: maximum, cli_flag: flag },
        },
        remediation: {
          action: expect.stringContaining(`Pass a larger ${flag}`),
        },
      });
    }
  },
);

cliTest(
  "adds the CLI flag to a pyc budget refusal's structured limit",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-pyc-cli-limit-");
    const path = join(directory, "sample.pyc");
    await writeFile(path, pythonPycFixture("py311", { nested: true }));
    const refused = await cli.run({
      arguments: ["inspect-python-pyc", path, "--max-objects", "1", "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_objects",
          effective_value: 1,
          cli_flag: "--max-objects",
        },
      },
    });
    expect(
      (refused.json as { remediation: { action: string } }).remediation.action,
    ).toContain("Pass a larger --max-objects");
  },
);
