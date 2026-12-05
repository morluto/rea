import {
  ARM_BUILD_ATTRIBUTES_MAX_BYTES,
  parseArmBuildAttributes,
} from "../domain/armBuildAttributes.js";
import type { ArmElfAttributesObservation } from "../domain/binaryTargetTypes.js";
import type { ElfDeclarationRead } from "../domain/elfDeclaredRanges.js";
import { visitElfSectionHeaders } from "../domain/elfSectionTable.js";

const SHT_ARM_ATTRIBUTES = 0x70000003;

const unavailable = (reason: string): ArmElfAttributesObservation => ({
  status: "unavailable",
  reason,
});

/**
 * Read the `.ARM.attributes` declarations of an admitted ELF32 ARM image,
 * finding the section by type rather than by name. The caller satisfies each
 * read from its own descriptor. Every ARM ELF loaded before REA read these
 * declarations, so a missing section is an inspected absence, and a section
 * REA cannot read leaves them unknown; neither fails resolution.
 */
export function* readArmElfAttributes(
  prefix: Buffer,
  fileSize: number,
): Generator<ElfDeclarationRead, ArmElfAttributesObservation, Buffer> {
  let found: { readonly offset: bigint; readonly size: bigint } | undefined;
  let duplicated = false;
  const visited = yield* visitElfSectionHeaders(prefix, fileSize, (section) => {
    if (section.type !== SHT_ARM_ATTRIBUTES) return undefined;
    if (found !== undefined) duplicated = true;
    else found = { offset: section.offset, size: section.size };
    return undefined;
  });
  if (!visited.ok) return unavailable(visited.error);
  if (visited.value.sections.count === 0)
    return unavailable("the image has no section header table");
  if (duplicated)
    return unavailable("the image has more than one attributes section");
  if (found === undefined) return { status: "absent" };
  if (found.size === 0n || found.size > BigInt(ARM_BUILD_ATTRIBUTES_MAX_BYTES))
    return unavailable(
      `the attributes section has ${String(found.size)} bytes, outside the read bound of 1 to ${ARM_BUILD_ATTRIBUTES_MAX_BYTES}`,
    );
  const size = Number(found.size);
  const bytes = yield { offset: Number(found.offset), size };
  if (bytes.length !== size)
    return unavailable("the attributes section is shorter than its header");
  const parsed = parseArmBuildAttributes(
    bytes,
    visited.value.header.byteOrder === "little",
  );
  return parsed.ok
    ? { status: "declared", declarations: parsed.value }
    : unavailable(parsed.error);
}
