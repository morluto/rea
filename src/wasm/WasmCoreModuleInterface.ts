import type { DecodedComponent } from "../domain/wasm/wasmComponent.js";
import { readWasmPreamble } from "../domain/wasm/wasmPreamble.js";
import {
  isWasmComponentFormatFailure,
  malformedComponent,
  unsupportedComponent,
  WasmComponentReader,
  type DecodeItemBudget,
  type WasmComponentFormatFailure,
} from "./WasmComponentReader.js";
import { decodeCoreExternType } from "./WasmCoreTypes.js";

type CoreModuleInterface =
  DecodedComponent["core_modules"][number]["interface"];
type CoreExportKind = CoreModuleInterface["exports"][number]["kind"];

const IMPORT_SECTION = 2;
const EXPORT_SECTION = 7;
const EXPORT_KINDS: readonly CoreExportKind[] = [
  "func",
  "table",
  "memory",
  "global",
  "tag",
];

export const coreModuleVersion = (
  bytes: Uint8Array,
  start: number,
  end: number,
): number | null => {
  const preamble = readWasmPreamble(bytes, start, end);
  return preamble?.layer === 0 ? preamble.version : null;
};

const decodeImports = (
  section: WasmComponentReader,
  imports: CoreModuleInterface["imports"],
): void => {
  const count = section.count("core imports");
  for (let index = 0; index < count; index += 1)
    imports.push({
      module: section.name("core import module name"),
      name: section.name("core import name"),
      type: decodeCoreExternType(section),
    });
  section.expectEnd("core import section");
};

const decodeExports = (
  section: WasmComponentReader,
  exports: CoreModuleInterface["exports"],
): void => {
  const count = section.count("core exports");
  for (let index = 0; index < count; index += 1) {
    const name = section.name("core export name");
    const at = section.offset;
    const kind = EXPORT_KINDS[section.byte("core export kind")];
    if (kind === undefined)
      throw section.unsupported("Unknown core export kind", at);
    exports.push({ name, kind, index: section.u32("core export index") });
  }
  section.expectEnd("core export section");
};

export interface CoreModuleInterfaceDecoding {
  readonly interface: CoreModuleInterface;
  readonly failure: WasmComponentFormatFailure | null;
}

const headerFailure = (
  bytes: Uint8Array,
  start: number,
  end: number,
): WasmComponentFormatFailure | null => {
  const preamble = readWasmPreamble(bytes, start, end);
  if (preamble === undefined)
    return malformedComponent(
      start,
      "Embedded module has no WebAssembly header",
    );
  if (preamble.layer !== 0)
    return unsupportedComponent(
      start,
      `Embedded module has layer ${String(preamble.layer)}, not a core module`,
    );
  if (preamble.version !== 1)
    return unsupportedComponent(
      start,
      `Embedded core module version ${String(preamble.version)} is not decoded`,
    );
  return null;
};

const incomplete = (
  failure: WasmComponentFormatFailure,
  imports: CoreModuleInterface["imports"],
  exports: CoreModuleInterface["exports"],
): CoreModuleInterfaceDecoding => ({
  interface: {
    status: "not_decoded",
    reason: failure.message,
    imports,
    exports,
  },
  failure,
});

export const decodeCoreModuleInterface = (
  bytes: Uint8Array,
  start: number,
  end: number,
  budget: DecodeItemBudget,
): CoreModuleInterfaceDecoding => {
  const header = headerFailure(bytes, start, end);
  if (header !== null) return incomplete(header, [], []);
  const imports: CoreModuleInterface["imports"] = [];
  const exports: CoreModuleInterface["exports"] = [];
  try {
    const reader = new WasmComponentReader(bytes, start + 8, end, budget);
    while (!reader.atEnd) {
      const id = reader.byte("core section id");
      const section = reader.sub(
        reader.u32("core section size"),
        "core section",
      );
      if (id === IMPORT_SECTION) decodeImports(section, imports);
      else if (id === EXPORT_SECTION) decodeExports(section, exports);
    }
  } catch (cause: unknown) {
    if (!isWasmComponentFormatFailure(cause)) throw cause;
    return incomplete(cause, imports, exports);
  }
  return {
    interface: { status: "decoded", reason: null, imports, exports },
    failure: null,
  };
};
