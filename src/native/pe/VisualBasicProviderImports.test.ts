import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BinaryResourceFailure } from "../../domain/binaryContainer.js";
import { PE_IMPORT_BUDGETS } from "../../domain/native/peImports.js";
import { inspectVisualBasicInputSchema } from "../../domain/native/visualBasic.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { visualBasicFixture } from "./VisualBasic.fixture.js";
import { VisualBasicProvider } from "./VisualBasicProvider.js";

// An import table past the shared reader's fixed ceilings needs hundreds of
// thousands of thunks; the parser's own limit failure stands in for it.
const parse = vi.hoisted(() => vi.fn());
vi.mock("./PeImportParser.js", () => ({ parsePeImportsFromHandle: parse }));

it("keeps why the import table could not resolve the runtime call", async () => {
  parse.mockRejectedValueOnce(
    new BinaryResourceFailure(
      "structure",
      PE_IMPORT_BUDGETS.max_functions.maximum,
      "Import inventory lists more functions than the max_functions allowance (262144)",
      "functions",
    ),
  );
  const root = await createTestTempDirectory("rea-visual-basic-imports-");
  const path = join(root, "legacy.exe");
  const fixture = visualBasicFixture();
  await writeFile(path, fixture.bytes);
  const provider = new VisualBasicProvider();
  try {
    const result = await provider.inspect(
      inspectVisualBasicInputSchema.parse({ path }),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(parse.mock.calls[0]![2]).toMatchObject({
      max_dlls: PE_IMPORT_BUDGETS.max_dlls.maximum,
      max_functions: PE_IMPORT_BUDGETS.max_functions.maximum,
      max_text_bytes: PE_IMPORT_BUDGETS.max_text_bytes.maximum,
    });
    expect(result.value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(result.value.issues).toEqual([
      {
        structure: "imports",
        index: null,
        va: `0x${(0x400000 + fixture.iat).toString(16)}`,
        reason: "imports_unreadable",
        message: expect.stringContaining("max_functions allowance (262144)"),
      },
    ]);
    expect(result.value.coverage.status).toBe("partial");
  } finally {
    await provider.close();
  }
});
