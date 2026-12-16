import { err, ok, type Result } from "./result.js";

interface AttributeRange {
  readonly start: number;
  readonly end: number;
}

interface AttributeSubsection extends AttributeRange {
  readonly vendor: string;
}

interface AeabiScope extends AttributeRange {
  readonly scope: 1 | 2 | 3;
}

interface AttributeReaders {
  readonly u32: (offset: number) => number;
  readonly uleb: (
    offset: number,
    end: number,
  ) => { readonly value: number; readonly next: number } | null;
}

/** Stream vendor ranges so callers can retain observations before a later error. */
export const visitArmAttributeSubsections = (
  bytes: Buffer,
  start: number,
  end: number,
  u32: AttributeReaders["u32"],
  visit: (subsection: AttributeSubsection) => Result<void, string>,
): Result<void, string> => {
  if (start >= end || bytes[start] !== 0x41)
    return err("The section does not start with format version 'A'.");
  let at = start + 1;
  while (at < end) {
    if (end - at < 4)
      return err(
        `${String(end - at)} trailing bytes at file offset ${String(at)} cannot hold a subsection header`,
      );
    const length = u32(at);
    if (length < 5 || length > end - at)
      return err(
        `Subsection at file offset ${String(at)} declares length ${String(length)} past the section`,
      );
    const subsectionEnd = at + length;
    const ownerOffset = bytes.subarray(at + 4, subsectionEnd).indexOf(0);
    const ownerEnd = ownerOffset < 0 ? -1 : at + 4 + ownerOffset;
    if (ownerEnd < 0 || ownerEnd >= subsectionEnd)
      return err(
        `Attribute vendor at file offset ${String(at + 4)} is not terminated inside the subsection`,
      );
    const result = visit({
      vendor: bytes.toString("latin1", at + 4, ownerEnd),
      start: ownerEnd + 1,
      end: subsectionEnd,
    });
    if (!result.ok) return result;
    at = subsectionEnd;
  }
  return ok(undefined);
};

/** Decode each scope and its index list once; consumers own attribute semantics. */
export const visitAeabiScopes = (
  start: number,
  end: number,
  readers: AttributeReaders,
  visit: (scope: AeabiScope) => Result<void, string>,
): Result<void, string> => {
  let at = start;
  while (at < end) {
    const tag = readers.uleb(at, end);
    if (tag === null || (tag.value !== 1 && tag.value !== 2 && tag.value !== 3))
      return err(`Invalid AEABI scope at file offset ${String(at)}`);
    if (end - tag.next < 4)
      return err(
        `Attribute scope header at file offset ${String(at)} is truncated`,
      );
    const size = readers.u32(tag.next);
    const scopeEnd = at + size;
    if (size < tag.next - at + 4 || size > end - at)
      return err(
        `Attribute scope at file offset ${String(at)} declares size ${String(size)} past the subsection`,
      );
    let attributesStart = tag.next + 4;
    if (tag.value !== 1) {
      for (;;) {
        const index = readers.uleb(attributesStart, scopeEnd);
        if (index === null)
          return err(
            `Attribute scope index list at file offset ${String(attributesStart)} is not terminated inside the scope`,
          );
        attributesStart = index.next;
        if (index.value === 0) break;
      }
    }
    const result = visit({
      scope: tag.value,
      start: attributesStart,
      end: scopeEnd,
    });
    if (!result.ok) return result;
    at = scopeEnd;
  }
  return ok(undefined);
};
