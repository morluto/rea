import { peExportImage } from "./binaryDiagnostics/nativeExports.js";

/** `mov eax, imm32; ret` and `mov ax, imm16; ret`, as UniFFI's constant functions compile. */
export const x86Return32 = (value: number): Buffer => {
  const bytes = Buffer.of(0xb8, 0, 0, 0, 0, 0xc3);
  bytes.writeUInt32LE(value, 1);
  return bytes;
};
export const x86Return16 = (value: number): Buffer => {
  const bytes = Buffer.of(0x66, 0xb8, 0, 0, 0xc3);
  bytes.writeUInt16LE(value, 2);
  return bytes;
};

/** Function bodies go in unused header space, which maps to the same file offsets. */
const BODY_RVA = 0x240;
const BODY_BYTES = 16;

/**
 * A PE32+ library whose named exports point at their own 16-byte bodies.
 * Names are sorted, as a PE name table must be.
 */
export const uniffiLibraryImage = (
  rows: readonly { readonly name: string; readonly bytes?: Buffer }[],
): Buffer => {
  const sorted = [...rows].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  if (BODY_RVA + sorted.length * BODY_BYTES > 0x400)
    throw new Error("Too many fixture exports for the header space");
  const image = peExportImage({
    functions: sorted.map((_, index) => ({
      rva: BODY_RVA + index * BODY_BYTES,
    })),
    names: sorted.map(({ name }, index) => ({ name, index })),
  });
  sorted.forEach(({ bytes }, index) =>
    bytes?.copy(image, BODY_RVA + index * BODY_BYTES),
  );
  return image;
};

/** A small engine: one object with a constructor and a method, and one function. */
export const engineLibrary = (): Buffer =>
  uniffiLibraryImage([
    { name: "ffi_engine_uniffi_contract_version", bytes: x86Return32(26) },
    { name: "uniffi_engine_checksum_func_version", bytes: x86Return16(0x422e) },
    {
      name: "uniffi_engine_checksum_method_engine_search",
      bytes: x86Return16(7),
    },
    { name: "uniffi_engine_fn_func_version" },
    { name: "uniffi_engine_fn_constructor_engine_new" },
    { name: "uniffi_engine_fn_method_engine_search" },
    { name: "uniffi_engine_fn_free_engine" },
  ]);
