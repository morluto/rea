import { peImportImage } from "../../../fixtures/binaryDiagnostics/peImports.js";
import { peLoadConfigImage } from "../../../../src/native/pe/PeLoadConfig.fixture.js";
import { peRichHeaderImage } from "../../../../src/native/pe/PeRichHeader.fixture.js";
import { targetFailureReaders, type TargetFailureCase } from "../registry.js";

const withoutMz = (
  image: (options: { readonly bits: 32 | 64 }) => Buffer,
): TargetFailureCase[] =>
  ([32, 64] as const).flatMap((bits) =>
    (
      [
        ["zz", Buffer.from("ZZ")],
        ["high-bit", Buffer.from([0xcd, 0xda])],
      ] as const
    ).map(([name, prefix]) => ({
      name: `pe${String(bits)}-${name}-dos-signature`,
      kind: "unrecognized" as const,
      bytes: () => {
        const bytes = image({ bits });
        prefix.copy(bytes);
        return bytes;
      },
      identity: true,
    })),
  );

export default targetFailureReaders([
  {
    operation: "inspect_pe_imports",
    cases: [
      ...withoutMz(peImportImage),
      {
        name: "partial-mz-signature",
        kind: "truncated",
        bytes: () => Buffer.from("M"),
        facts: {
          format: "native-binary",
          field: "header",
          offset: 0,
          available_bytes: 1,
          required_bytes: 28,
        },
        identity: true,
      },
      {
        name: "foreign-dos-signature",
        kind: "unrecognized",
        bytes: () => Buffer.from("XX"),
        identity: true,
      },
    ],
  },
  { operation: "inspect_pe_load_config", cases: withoutMz(peLoadConfigImage) },
  {
    operation: "inspect_pe_rich_header",
    cases: withoutMz(({ bits }) => peRichHeaderImage({ plus: bits === 64 })),
  },
]);
