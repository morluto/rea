import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import { malformedInput } from "../domain/parseFailure.js";
import type { PointerResolution } from "../domain/apple/appleMachoFixups.js";
import type { Section } from "../domain/apple/appleMachoSelection.js";
import type { ObjcSwiftMetadata } from "../domain/native/objcSwiftMetadata.js";
import { expectedAppleMetadataReadFailure } from "./AppleMetadataReadFailure.js";
import { readLocalClass } from "./AppleObjcDispatchFacets.js";

/** Measure list slots independently of the number of methods or properties on a class. */
export function* readObjcClassIdentities(
  sections: readonly Section[],
  resolve: (field: bigint) => PointerResolution,
  string: (address: bigint) => string,
  maxSlots: number,
  result: ObjcSwiftMetadata,
): Generator<void, void, void> {
  const lists = sections.filter(({ name }) => name === "__objc_classlist");
  let total = 0;
  for (const section of lists) {
    if (section.size % 8 !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        "Misaligned Objective-C class-list size",
      );
    total += section.size / 8;
    if (!Number.isSafeInteger(total))
      throw malformedInput(
        "macho",
        "Objective-C class-list slot count overflow",
      );
  }
  const names = new Map<bigint, string>();
  const pointer = (field: bigint): bigint => {
    const value = resolve(field);
    if (
      (value.kind === "rebase" || value.kind === "raw") &&
      value.target !== 0n
    )
      return value.target;
    throw malformedInput(
      "macho",
      "Class identity requires an in-image pointer",
    );
  };
  let examined = 0,
    decoded = 0;
  for (const section of lists) {
    for (
      let index = 0;
      index < section.size / 8 && examined < maxSlots;
      index++
    ) {
      if ((examined & 255) === 0) yield;
      examined++;
      try {
        const address = pointer(section.address + BigInt(index * 8));
        if (!names.has(address)) {
          const identity = readLocalClass({ pointer, string }, address);
          names.set(address, identity.name);
        }
        decoded++;
      } catch (error: unknown) {
        if (expectedAppleMetadataReadFailure(error) === null) throw error;
      }
    }
    if (examined === maxSlots) break;
  }
  result.objc_class_list_entries = Array.from(names, ([address, name]) => ({
    name,
    file_declared_address: `0x${address.toString(16)}`,
  }));
  const reasons = [
    ...(examined < total ? ["max_records_reached"] : []),
    ...(decoded < examined ? ["class_identity_unreadable"] : []),
  ];
  result.coverage.push({
    facet: "objc_class_list",
    examined,
    decoded,
    status: reasons.length ? "partial" : "complete",
    reason: reasons.join(", ") || null,
  });
  result.objc_class_list_slots = total;
}
