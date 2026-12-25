import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { managedNativeVerificationResultSchema } from "../../../src/domain/managed/managedNativeVerificationSchemas.js";
import { buildManagedPeFixture } from "../../../src/dotnet/ManagedPe.fixture.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  elfExportImage,
  peExportImage,
} from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { createManagedStaticTestSession } from "../../fixtures/managedStaticSession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk } from "../../support/mcp/toolResult.js";

it.each(["pe", "elf"] as const)(
  "verifies P/Invoke declarations from retained %s export summaries after source deletion",
  async (format) => {
    const directory = await createTestTempDirectory(
      "rea-managed-export-summary-",
    );
    const managedPath = join(directory, "managed.dll");
    const nativePath = join(
      directory,
      format === "pe" ? "nativehelper.dll" : "libnativehelper.so",
    );
    await writeFile(
      managedPath,
      buildManagedPeFixture({
        pinvoke: {
          moduleName: "nativehelper",
          importName: "open_native",
          mappingFlags: 0x0201,
        },
      }),
    );
    await writeFile(
      nativePath,
      format === "pe"
        ? peExportImage({
            functions: [{ rva: 0x1300 }],
            names: [{ name: "open_native", index: 0 }],
          })
        : elfExportImage({
            symbols: [{ name: "open_native", value: 0x1234n }],
          }),
    );
    const { client } = await createApplicationMcpHarness({
      session: createManagedStaticTestSession(),
    });
    const call = async (name: string, args: Record<string, unknown>) =>
      parseEvidence((await callOk(client, name, args)).structuredContent);
    const managed = await call("inspect_managed_native_boundaries", {
      path: managedPath,
    });
    const complete = await call("inspect_native_exports", {
      path: nativePath,
      detail: "complete",
    });
    const summary = await call("inspect_native_exports", {
      path: nativePath,
      detail: "summary",
    });
    expect(summary.operation).toBe("inspect_analysis_view");
    expect(summary.normalized_result).toMatchObject({
      parent_evidence_id: complete.evidence_id,
    });
    await rm(managedPath);
    await rm(nativePath);

    const managedReference = {
      kind: "retained-evidence",
      evidence_id: managed.evidence_id,
    };
    const control = await call("verify_managed_native_boundaries", {
      managed_boundaries: managedReference,
      native_observations: [complete],
    });
    const expected = managedNativeVerificationResultSchema.parse(
      control.normalized_result,
    );
    expect(expected.summary).toMatchObject({ verified: 1, unresolved: 0 });
    expect(expected.pinvoke_imports[0]).toMatchObject({
      status: "verified",
      basis: "exact-export-name",
      matched_native: {
        evidence_id: complete.evidence_id,
        name: "open_native",
        address: format === "pe" ? "0x180001300" : "0x1234",
        source: "native-export",
      },
    });

    for (const native of [
      { kind: "retained-evidence", evidence_id: summary.evidence_id },
      summary,
    ]) {
      const verified = await call("verify_managed_native_boundaries", {
        managed_boundaries: managedReference,
        native_observations: [native],
      });
      expect(
        managedNativeVerificationResultSchema.parse(verified.normalized_result),
      ).toEqual(expected);
      expect(verified.evidence_links).toEqual([
        managed.evidence_id,
        complete.evidence_id,
      ]);
    }
  },
);
