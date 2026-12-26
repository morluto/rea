import { expect, it } from "vitest";
import { createEspNvsService } from "../../src/composition/binaryDiagnostics/espNvs.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../support/closedAfterTest.js";

it("reports the selected file size when an NVS image exceeds the caller's budget", async () => {
  const path = await createTestTempFile(
    "rea-nvs-budget-",
    "flash.bin",
    Buffer.alloc(8192, 0xff),
  );
  const service = closedAfterTest(createEspNvsService());
  const result = await service.inspect({ path, max_file_bytes: 4096 });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      limit: {
        control_kind: "parameter",
        parameter: "max_file_bytes",
        effective_value: 4096,
        required_value: 8192,
      },
    },
  });
});
