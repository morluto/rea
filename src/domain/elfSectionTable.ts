import {
  elfDeclarationFailureMessage,
  elfHeaderTableBatches,
  readElfTableDeclarations,
  type ElfDeclarationRead,
  type ElfTableDeclarations,
} from "./elfDeclaredRanges.js";
import {
  readElfSectionHeader,
  type ElfSectionHeader,
} from "./elfSectionHeader.js";
import { err, ok, type Result } from "./result.js";

type SectionVisitor = (
  section: ElfSectionHeader,
  index: number,
  tables: ElfTableDeclarations,
) => string | undefined;

export function* visitElfSectionHeaders(
  prefix: Buffer,
  fileSize: number,
  visit: SectionVisitor,
): Generator<ElfDeclarationRead, Result<ElfTableDeclarations, string>, Buffer> {
  const declarations = yield* readElfTableDeclarations(prefix, fileSize);
  if (!declarations.ok)
    return err(elfDeclarationFailureMessage(declarations.error));
  return yield* visitDeclaredElfSectionHeaders(declarations.value, visit);
}

export function* visitDeclaredElfSectionHeaders(
  tables: ElfTableDeclarations,
  visit: SectionVisitor,
  options?: Parameters<typeof elfHeaderTableBatches>[1],
): Generator<ElfDeclarationRead, Result<ElfTableDeclarations, string>, Buffer> {
  const { header, sections } = tables;
  const little = header.byteOrder === "little";
  for (const { index, count, offset, size } of elfHeaderTableBatches(
    sections,
    options,
  )) {
    const bytes = yield { offset, size };
    if (bytes.length !== size) return err("truncated ELF section header table");
    for (let item = 0; item < count; item += 1) {
      const at = item * sections.width;
      const parsed = readElfSectionHeader(
        bytes.subarray(at, at + sections.width),
        header.elfClass,
        little,
      );
      if (!parsed.ok) return err(parsed.error.message);
      const failure = visit(parsed.value, index + item, tables);
      if (failure !== undefined) return err(failure);
    }
  }
  return ok(tables);
}
