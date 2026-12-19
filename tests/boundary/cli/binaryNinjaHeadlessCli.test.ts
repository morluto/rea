import { chmod, stat } from "node:fs/promises";
import { expect } from "vitest";
import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest(
  "reports an explicit headless installation error before launching an interpreter",
  async ({ cli, workspace }) => {
    const target = await workspace.write("target.elf", elf(2, 1, 62));
    const installDir = workspace.path("missing-installation");
    const result = await cli.run({
      arguments: [
        "decompile",
        target,
        "main",
        "--provider",
        "binary-ninja-headless",
        "--json",
      ],
      environment: {
        ...workspace.environment,
        BINARY_NINJA_INSTALL_DIR: installDir,
        REA_LOG_LEVEL: "silent",
      },
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      remediation: {
        action: expect.stringContaining("BINARY_NINJA_INSTALL_DIR"),
      },
      details: {
        selection_reason: "provider_unavailable",
        requested_provider_id: "binary-ninja-headless",
        rejections: expect.arrayContaining([
          expect.objectContaining({
            provider_id: "binary-ninja-headless",
            origin: "availability",
            reason: expect.stringContaining(installDir),
          }),
        ]),
      },
    });
    expect(result.json).not.toHaveProperty(
      "details.provider_id_at_open_completion",
    );
  },
);

workspaceCliTest(
  "checks the explicit headless installation without starting the interpreter",
  async ({ cli, workspace }) => {
    const installDir = workspace.path("installation");
    const pythonPath =
      process.platform === "win32"
        ? process.execPath
        : await workspace.write(
            "interpreter",
            '#!/bin/sh\nprintf touched > "$0.was-run"\n',
          );
    if (process.platform !== "win32") await chmod(pythonPath, 0o700);
    const environment = {
      ...workspace.environment,
      BINARY_NINJA_INSTALL_DIR: installDir,
      REA_BINARY_NINJA_PYTHON: pythonPath,
      REA_LOG_LEVEL: "silent",
    };
    const inspect = () =>
      cli.run({
        arguments: ["doctor", "--provider", "binary-ninja-headless", "--json"],
        environment,
      });
    await workspace.mkdir("installation");
    const missing = await inspect();
    expect(missing.exitCode, missing.stderr).toBe(1);
    expect(missing.json).toMatchObject({
      providerInspections: expect.arrayContaining([
        expect.objectContaining({
          id: "binary-ninja-headless",
          available: false,
          checks: [
            expect.objectContaining({
              ok: false,
              code: "runtime_missing",
              classification: "missing_dependency",
              remediation: expect.stringContaining(
                "rea doctor --provider binary-ninja-headless",
              ),
            }),
          ],
        }),
      ]),
    });

    await workspace.write("installation/python/binaryninja/__init__.py", "");
    const ready = await inspect();
    expect(ready.exitCode, ready.stderr).toBe(0);
    expect(ready.json).toMatchObject({
      providerInspections: expect.arrayContaining([
        expect.objectContaining({
          id: "binary-ninja-headless",
          available: null,
          providerVersion: null,
          checks: [
            expect.objectContaining({
              name: "installation",
              ok: true,
              details: expect.objectContaining({
                api_dir: workspace.path("installation/python"),
                python_path: pythonPath,
                engine_probed: false,
                license_verified: false,
              }),
            }),
          ],
        }),
      ]),
    });
    const providers = await cli.run({
      arguments: ["providers", "--json"],
      environment,
    });
    expect(providers.exitCode, providers.stderr).toBe(0);
    expect(providers.json).toMatchObject({
      analysis_provider_binding: null,
      analysis_provider_candidates: expect.arrayContaining([
        expect.objectContaining({
          provider: expect.objectContaining({ id: "binary-ninja-headless" }),
          selected: false,
          availability: expect.objectContaining({
            status: "available",
            diagnostics: expect.objectContaining({
              requires_explicit_selection: true,
              engine_probed: false,
              license_verified: false,
            }),
          }),
        }),
      ]),
    });
    if (process.platform !== "win32")
      await expect(stat(`${pythonPath}.was-run`)).rejects.toMatchObject({
        code: "ENOENT",
      });
  },
);
