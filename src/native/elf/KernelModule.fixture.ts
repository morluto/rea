import {
  elfSectionTableFixture,
  type ElfFixtureSection,
} from "./ElfSectionTable.fixture.js";
const concat = (...parts: readonly Buffer[]): Buffer => Buffer.concat(parts);

/** One `__versions` record: unsigned long CRC plus a fixed NUL-padded name. */
export const modversionEntry = (
  crc: number | bigint,
  name: string,
  bits: 32 | 64,
  little: boolean,
): Buffer => {
  const bytes = Buffer.alloc(64);
  const encoded = Buffer.from(name, "latin1");
  if (bits === 64) {
    const value = BigInt(crc);
    if (little) bytes.writeBigUInt64LE(value, 0);
    else bytes.writeBigUInt64BE(value, 0);
    if (encoded.length >= 56)
      throw new Error("ELF64 modversion name must fit in 56 bytes");
    encoded.copy(bytes, 8);
    return bytes;
  }
  if (little) bytes.writeUInt32LE(Number(crc), 0);
  else bytes.writeUInt32BE(Number(crc), 0);
  if (encoded.length >= 60)
    throw new Error("ELF32 modversion name must fit in 60 bytes");
  encoded.copy(bytes, 4);
  return bytes;
};

/**
 * Appended module signature trailer. `sigLen` defaults to the PKCS#7 length;
 * a larger value builds an inconsistent trailer.
 */
export const moduleSignatureTrailer = (
  pkcs7: Buffer,
  sigLen = pkcs7.length,
): Buffer => {
  const info = Buffer.alloc(12);
  info[2] = 2;
  info.writeUInt32BE(sigLen >>> 0, 8);
  // Linux MODULE_SIG_STRING includes the final newline:
  // https://code.googlesource.com/linux/torvalds/linux/+/78273df7f646f8daf2604ec714bea0897cd03aae/include/linux/module_signature.h
  return concat(
    pkcs7,
    info,
    Buffer.from("~Module signature appended~\n", "latin1"),
  );
};

export interface KernelModuleFixtureOptions {
  readonly bits?: 32 | 64;
  readonly little?: boolean;
  readonly type?: number;
  readonly machine?: number;
  /** Null omits the section. Undefined uses the synthetic default. */
  readonly modinfo?: Buffer | null;
  readonly versions?: Buffer | null;
  readonly thisModule?: Buffer | null;
  readonly ksymtab?: Buffer | null;
  readonly initText?: Buffer | null;
  readonly exitText?: Buffer | null;
  /** Null omits the trailer. Undefined appends a consistent PKCS#7 trailer. */
  readonly signature?: Buffer | null;
  /** Extra file-backed sections that share one name-table string; empty by default. */
  readonly sharedNameSections?: {
    readonly name: string;
    readonly count: number;
    readonly body?: Buffer;
  };
}

const defaultModinfo = (): Buffer =>
  Buffer.from(
    "license=GPL\0vermagic=5.15.0 SMP mod_unload\0alias=pci:v1\0alias=pci:v2\0name=demo\0depends=\0",
    "latin1",
  );

const defaultVersions = (bits: 32 | 64, little: boolean): Buffer =>
  concat(
    modversionEntry(0x12345678, "printk", bits, little),
    modversionEntry(0x90abcdef, "module_layout", bits, little),
  );

const defaultPkcs7 = (): Buffer => Buffer.from("fake-pkcs7-bytes", "latin1");

/** Synthetic ET_REL image with kernel-module sections and an optional trailer. */
export const kernelModuleFixture = (
  options: KernelModuleFixtureOptions = {},
): Buffer => {
  const bits = options.bits ?? 64;
  const little = options.little ?? true;
  const chosen = (
    value: Buffer | null | undefined,
    fallback: () => Buffer,
  ): Buffer | null =>
    value === null ? null : value === undefined ? fallback() : value;
  const bodies: ElfFixtureSection[] = [];
  const add = (name: string, body: Buffer | null): void => {
    if (body !== null) bodies.push({ name, type: 1, body });
  };
  add(".modinfo", chosen(options.modinfo, defaultModinfo));
  add(
    "__versions",
    chosen(options.versions, () => defaultVersions(bits, little)),
  );
  add(
    ".gnu.linkonce.this_module",
    chosen(options.thisModule, () => Buffer.alloc(8, 0x11)),
  );
  add(
    "__ksymtab",
    chosen(options.ksymtab, () => Buffer.alloc(8, 0x22)),
  );
  add(
    ".init.text",
    chosen(options.initText, () => Buffer.from([0x90, 0x90, 0x90, 0x90])),
  );
  add(
    ".exit.text",
    chosen(options.exitText, () => Buffer.from([0xc3])),
  );
  const shared = options.sharedNameSections;
  if (shared !== undefined)
    for (let index = 0; index < shared.count; index++)
      bodies.push({
        name: shared.name,
        type: 1,
        body: shared.body ?? Buffer.alloc(0),
      });
  const signature =
    options.signature === null
      ? Buffer.alloc(0)
      : (options.signature ?? moduleSignatureTrailer(defaultPkcs7()));
  return elfSectionTableFixture(bodies, {
    bits,
    little,
    type: options.type ?? 1,
    machine: options.machine ?? (bits === 64 ? 62 : 20),
    trailer: signature,
  });
};

/** Whole-file compression magics this operation recognizes and does not decode. */
export const compressedKernelModuleContainer = (
  codec: "gzip" | "xz" | "zstd",
): Buffer => {
  switch (codec) {
    case "gzip":
      return Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    case "xz":
      return Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00]);
    case "zstd":
      return Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]);
  }
};
