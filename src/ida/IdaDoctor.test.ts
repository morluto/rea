import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { inspectIdaRegistration } from "./IdaDoctor.js";
import { providerRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";

const resourceScope: RetainedResourceScope = {
  retain: () => undefined,
  run: (operation) => operation(),
};

it.each([true, false])(
  "uses allocation filesystem resolution without creating entries (traversed directory exists=%s)",
  async (exists) => {
    const root = await createTestTempDirectory("rea-ida-workspace-parent-");
    const path = join(root, "registration.json");
    await mkdir(join(root, "existing"));
    const rawRoot = exists ? `${root}/existing/..` : `${root}/missing/..`;
    await writeFile(
      path,
      JSON.stringify({
        command: "python",
        mode: "headless",
        workspaceRoot: rawRoot,
      }),
    );
    const before = (await readdir(root)).sort();
    const inspection = await inspectIdaRegistration(path, resourceScope);
    const after = (await readdir(root)).sort();
    expect(inspection.available).toBe(exists || process.platform === "win32");
    expect(
      inspection.checks.find(({ name }) => name === "private_workspace")
        ?.detail,
    ).toContain(rawRoot);
    expect(after).toEqual(before);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a non-directory intermediate component before canonicalizing readiness",
  async () => {
    const root = await createTestTempDirectory("rea-ida-workspace-lookup-");
    const path = join(root, "registration.json");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await writeFile(join(root, "file"), "not a directory");
    const selected = `${root}/file/../workspace`;
    await writeFile(
      path,
      JSON.stringify({
        command: "provider-must-not-launch",
        mode: "headless",
        workspaceRoot: selected,
      }),
    );
    const before = (await readdir(root)).sort();
    const inspection = await inspectIdaRegistration(path, resourceScope);
    expect(inspection.available).toBe(false);
    const check = inspection.checks.find(
      ({ name }) => name === "private_workspace",
    );
    expect(check).toMatchObject({ ok: false, code: "invalid_configuration" });
    expect(check?.detail).toContain(selected);
    expect(check?.detail).toContain("ENOTDIR");
    expect((await readdir(root)).sort()).toEqual(before);
    expect(await readdir(workspace)).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "marks an unusable system temporary parent unavailable when workspaceRoot is omitted",
  async () => {
    const root = await createTestTempDirectory("rea-ida-default-parent-");
    const path = join(root, "registration.json");
    const unusableDefault = join(root, "not-a-directory");
    await writeFile(unusableDefault, "file");
    await writeFile(
      path,
      JSON.stringify({ command: "python", mode: "headless" }),
    );
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = unusableDefault;
    try {
      const inspection = await inspectIdaRegistration(path, resourceScope);
      expect(inspection.available).toBe(false);
      expect(
        inspection.checks.find(({ name }) => name === "private_workspace"),
      ).toMatchObject({
        ok: false,
        code: "invalid_configuration",
      });
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  },
);
it("keeps IDA configuration for setup without copying transport credentials or claiming runtime verification", async () => {
  const root = await createTestTempDirectory("rea-ida-doctor-");
  const path = join(root, "registration.json");
  await writeFile(
    path,
    JSON.stringify({
      url: "http://127.0.0.1:12345/mcp",
      headers: { Authorization: "Bearer fixture-secret" },
      mode: "headless",
    }),
  );
  const inspection = await inspectIdaRegistration(path, resourceScope);
  expect(inspection).toMatchObject({
    configured: true,
    available: true,
    providerVersion: null,
  });
  expect(inspection.checks[0]?.detail).toContain("no IDA process was launched");
  expect(providerRegistrationEnvironment([inspection])).toEqual({
    REA_IDA_MCP_CONFIG: path,
  });
  expect(JSON.stringify(inspection)).not.toContain("fixture-secret");
  await writeFile(path, JSON.stringify({ url: "https://example.com/mcp" }));
  expect(await inspectIdaRegistration(path, resourceScope)).toMatchObject({
    available: false,
    registrationEnvironment: {},
  });
  expect(await inspectIdaRegistration(undefined, resourceScope)).toMatchObject({
    configured: false,
    available: false,
  });
});

it.each([
  {
    registration: {
      mode: "headless",
      protocol: "native",
      url: "http://127.0.0.1:13337/mcp",
    },
    constraint: "requires attached mode",
  },
  {
    registration: {
      url: "http://192.0.2.10:13337/mcp",
      headers: { Authorization: "Bearer registration-secret" },
    },
    constraint: "local HTTP endpoint without URL credentials",
  },
  {
    registration: { command: "ida", workspaceRoot: "relative" },
    constraint: "workspaceRoot must be absolute",
  },
  ...[0, 2_147_483_648, 1.5, "registration-secret"].map((timeoutMs) => ({
    registration: { command: "ida", timeoutMs },
    constraint:
      "timeoutMs must be an integer from 1 to 2147483647 milliseconds",
  })),
  ...[1, 2_147_483_647].map((timeoutMs) => ({
    registration: { command: "ida", protocol: "native", timeoutMs },
    constraint: undefined,
  })),
])(
  "names the constraint of registration $registration",
  async ({ registration, constraint }) => {
    const root = await createTestTempDirectory("rea-ida-doctor-constraint-");
    const path = join(root, "registration.json");
    await writeFile(path, JSON.stringify(registration));
    const inspection = await inspectIdaRegistration(path, resourceScope);
    expect(inspection.available).toBe(constraint === undefined);
    expect(
      inspection.checks.find(({ name }) => name === "registration"),
    ).toMatchObject({
      ok: constraint === undefined,
      detail: expect.stringContaining(
        constraint ?? "no IDA process was launched",
      ),
    });
    expect(JSON.stringify(inspection)).not.toContain("registration-secret");
  },
);
