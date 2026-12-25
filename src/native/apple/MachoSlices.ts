import { machoArchitectureName } from "../../domain/apple/machoCpuIdentity.js";
import {
  frameLoadCommands,
  readMachoContainer,
  readSliceCommandTable,
  type MachoLoadCommand,
  type MachoSliceHeader,
  type ReadAt,
} from "../../domain/apple/machoLoadCommandReader.js";
import {
  validateFatSliceIdentity,
  type FatSliceDeclaration,
} from "../../domain/apple/machoContainer.js";
import { malformedInput } from "../../domain/parseFailure.js";
import { readFailureError } from "../../resources/index.js";

export interface MachoSliceRange {
  readonly offset: number;
  readonly size: number;
  readonly architecture: string;
  readonly issue: string | null;
  readonly declaration: FatSliceDeclaration | null;
}

export const machoSliceRanges = async (
  readAt: ReadAt,
  size: number,
): Promise<readonly MachoSliceRange[]> => {
  const container = await readMachoContainer(readAt, size);
  if (container.kind === "not-mach-o")
    throw malformedInput("mach-o", "The executable is not a Mach-O file");
  if (container.kind === "issue") throw readFailureError(container.failure);
  if (container.kind === "thin")
    return [
      {
        offset: 0,
        size,
        architecture: "unknown",
        issue: null,
        declaration: null,
      },
    ];
  const { header, hidden } = container;
  if (hidden?.status === "failed") throw readFailureError(hidden.failure);
  return [
    ...header.slices.map((declaration, index) => ({
      declaration,
      rangeIssue: header.rangeIssues[index] ?? null,
    })),
    ...(hidden === null ? [] : [hidden]),
  ].map(({ declaration, rangeIssue }) => ({
    offset: declaration.offset,
    size: declaration.size,
    architecture: machoArchitectureName(
      declaration.cpuType,
      declaration.cpuSubtype,
    ),
    issue: rangeIssue?.detail ?? null,
    declaration,
  }));
};

export const readMachoSliceCommands = async (
  readAt: ReadAt,
  range: MachoSliceRange,
  visit: (command: MachoLoadCommand, header: MachoSliceHeader) => void,
): Promise<MachoSliceHeader> => {
  const table = await readSliceCommandTable(readAt, range.offset, range.size);
  if (table.status === "failed") throw readFailureError(table.failure);
  const { header } = table;
  const conflict =
    range.declaration === null
      ? null
      : validateFatSliceIdentity(range.declaration, header);
  if (conflict !== null) throw malformedInput("mach-o", conflict);
  const framed = frameLoadCommands(table, (command) => visit(command, header));
  if (framed.status === "failed") throw readFailureError(framed.failure);
  return header;
};
