import { BinaryReader, bufferView } from "../binaryContainer.js";
import { IL2CPP_METADATA_MAGIC } from "./il2cppMetadata.js";

export const IL2CPP_METADATA_PREFIX_BYTES = 8;
export const IL2CPP_METADATA_MAGIC_BYTES = 4;

export type Il2cppMetadataHeaderPrefix =
  | {
      readonly kind: "unavailable-magic";
      readonly magic: null;
      readonly rawVersion: null;
      readonly version: null;
    }
  | {
      readonly kind: "partial-magic";
      readonly magic: null;
      readonly rawVersion: null;
      readonly version: null;
    }
  | {
      readonly kind: "other-magic";
      readonly magic: number;
      readonly rawVersion: null;
      readonly version: null;
    }
  | {
      readonly kind: "il2cpp";
      readonly magic: typeof IL2CPP_METADATA_MAGIC;
      readonly rawVersion: number | null;
      readonly version: number | null;
    };

const unavailableVersion = { rawVersion: null, version: null } as const;

const isMagicPrefix = (bytes: Uint8Array): boolean =>
  bytes.every(
    (byte, index) => byte === (IL2CPP_METADATA_MAGIC >>> (index * 8)) % 0x100,
  );

export const observeIl2cppMetadataHeaderPrefix = (
  bytes: Uint8Array,
): Il2cppMetadataHeaderPrefix => {
  if (bytes.byteLength < IL2CPP_METADATA_MAGIC_BYTES)
    return {
      kind:
        bytes.byteLength > 0 && isMagicPrefix(bytes)
          ? "partial-magic"
          : "unavailable-magic",
      magic: null,
      ...unavailableVersion,
    };
  const reader = new BinaryReader(bufferView(bytes), true, "il2cpp-metadata");
  const magic = reader.u32(0);
  if (magic !== IL2CPP_METADATA_MAGIC)
    return { kind: "other-magic", magic, ...unavailableVersion };
  const rawVersion =
    bytes.byteLength < IL2CPP_METADATA_PREFIX_BYTES ? null : reader.u32(4);
  return {
    kind: "il2cpp",
    magic,
    rawVersion,
    version: rawVersion === null ? null : rawVersion | 0,
  };
};
