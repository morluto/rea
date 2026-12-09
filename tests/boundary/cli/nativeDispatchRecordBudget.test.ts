import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { nativeDispatchMetadataResultSchema } from "../../../src/domain/native/objcSwiftMetadata.js";

import {
  objcAndSwiftRecordBudgetMacho,
  objcRecordBudgetMacho,
} from "../../fixtures/objcRecordBudgetMacho.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

describe.skipIf(process.platform !== "darwin")(
  "native dispatch declaration-local record budget",
  () => {
    cliTest.for([["protocol"], ["class"]] as const)(
      "marks an omitted $0 method list partial in public CLI output",
      async ([owner], { cli }) => {
        const directory = await createTestTempDirectory("rea-objc-budget-");
        const path = join(directory, "fixture.macho");
        // A class object has its own allowance, so the class declares one
        // method more than the members' allowance of one record.
        await writeFile(
          path,
          owner === "class"
            ? objcRecordBudgetMacho(owner, [0x700, 0x704])
            : objcRecordBudgetMacho(owner),
        );
        const output = await cli.run({
          arguments: [
            "inspect-native-dispatch-metadata",
            path,
            "--max-records",
            "1",
            "--json",
          ],
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(output.exitCode, `${output.stdout}\n${output.stderr}`).toBe(0);
        const result = nativeDispatchMetadataResultSchema.parse(
          parseEvidence(output.json).normalized_result,
        ).result;
        if (owner === "protocol") {
          expect(result?.objc_protocol_records).toMatchObject([
            {
              name: "FixtureProtocol",
              methods: [],
              decode: { status: "partial", reason: "max_records_reached" },
            },
          ]);
        } else {
          expect(result?.objc_classes).toMatchObject([
            {
              name: "FixtureClass",
              decode: { status: "partial", reason: "max_records_reached" },
            },
          ]);
          expect(result?.objc_dispatch_implementations).toHaveLength(1);
        }
        expect(result?.coverage).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              facet: "objc_class_method_ivar_metadata",
              status: "partial",
              reason: expect.stringContaining("max_records_reached"),
            }),
          ]),
        );
      },
    );

    cliTest.for([["1"], ["20000"]] as const)(
      "decodes Swift declarations beside Objective-C classes with --max-records %s",
      async ([maxRecords], { cli }) => {
        const directory = await createTestTempDirectory("rea-dispatch-family-");
        const path = join(directory, "fixture.macho");
        await writeFile(path, objcAndSwiftRecordBudgetMacho());
        const output = await cli.run({
          arguments: [
            "inspect-native-dispatch-metadata",
            path,
            "--max-records",
            maxRecords,
            "--json",
          ],
          environment: { REA_LOG_LEVEL: "silent" },
        });
        expect(output.exitCode, `${output.stdout}\n${output.stderr}`).toBe(0);
        const result = nativeDispatchMetadataResultSchema.parse(
          parseEvidence(output.json).normalized_result,
        ).result;
        expect(result?.swift_decls).toMatchObject([
          { name: "FamilyStruct", module: "FamilyModule" },
        ]);
        const facet = (name: string) =>
          result?.coverage.find((item) => item.facet === name);
        expect(facet("swift_declarations")).toMatchObject({
          status: "complete",
        });
        expect(facet("objc_class_method_ivar_metadata")).toMatchObject(
          maxRecords === "1"
            ? {
                status: "partial",
                reason: expect.stringContaining(
                  "stopped at max_records 1; retry with a larger max_records",
                ),
              }
            : { status: "complete" },
        );
      },
    );

    cliTest("refuses --max-records above 20000", async ({ cli }) => {
      const directory = await createTestTempDirectory("rea-dispatch-maximum-");
      const path = join(directory, "fixture.macho");
      await writeFile(path, objcAndSwiftRecordBudgetMacho());
      const output = await cli.run({
        arguments: [
          "inspect-native-dispatch-metadata",
          path,
          "--max-records",
          "20001",
          "--json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(output.exitCode).not.toBe(0);
      expect(output.json).toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: [
          {
            code: "too_big",
            path: "maxRecords",
            message: "Too big: expected number to be <=20000",
          },
        ],
      });
    });
  },
);
