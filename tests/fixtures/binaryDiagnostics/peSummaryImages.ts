import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import { peImportImage } from "./peImports.js";

export const KERNEL32_LIKE_DLLS = Array.from(
  { length: 200 },
  (_, index) =>
    `api-ms-win-core-set${String(index).padStart(3, "0")}-l1-1-0.dll`,
);
export const KERNEL32_LIKE_DELAY_DLLS = Array.from(
  { length: 20 },
  (_, index) => `ext-ms-win-delay${String(index).padStart(2, "0")}-l1-1-0.dll`,
);
const FUNCTIONS_PER_DLL = 8;

export const kernel32LikeImportImage = (): Buffer => {
  const dll = (name: string) => ({
    name,
    functions: Array.from({ length: FUNCTIONS_PER_DLL }, (_, index) => ({
      name: `${name.slice(0, -4).replaceAll("-", "_")}_Function${String(index)}`,
      hint: index,
    })),
  });
  return peImportImage({
    bits: 64,
    dlls: KERNEL32_LIKE_DLLS.map(dll),
    delayDlls: KERNEL32_LIKE_DELAY_DLLS.map(dll),
    sectionBytes: 0x80000,
  });
};
export const KERNEL32_LIKE_FUNCTIONS_PER_DLL = FUNCTIONS_PER_DLL;

export const NAMED_RESOURCE_TYPES = Array.from(
  { length: 40 },
  (_, index) =>
    `CUSTOM_TYPE_${String(index).padStart(2, "0")}_${"X".repeat(40)}`,
);

export const namedResourceImage = (): Buffer =>
  peResourceFixture(
    false,
    NAMED_RESOURCE_TYPES.flatMap((type) =>
      [1033, "NEUTRAL"].map((language) => ({
        type,
        name: 1,
        language,
        payload: Buffer.from("DATA"),
      })),
    ),
    256 * 1024,
  ).bytes;

export const explorerLikeResourceImage = (): Buffer =>
  peResourceFixture(
    false,
    [
      ...Array.from({ length: 40 }, (_, index) => ({
        type: 3,
        name: index + 1,
        language: 1033,
        payload: Buffer.from(`ICON${String(index)}`),
      })),
      ...Array.from({ length: 80 }, (_, index) =>
        [1033, 1041].map((language) => ({
          type: 6,
          name: index + 1,
          language,
          payload: Buffer.from(`STRINGS${String(index)}`),
        })),
      ).flat(),
      { type: 16, name: 1, language: 1033, payload: Buffer.from("VERSION") },
      { type: 24, name: 1, language: 1033, payload: Buffer.from("<xml/>") },
    ],
    256 * 1024,
  ).bytes;
