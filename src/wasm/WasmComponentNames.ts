import type { DecodedComponent } from "../domain/wasm/wasmComponent.js";
import {
  isWasmComponentFormatFailure,
  type WasmComponentFormatFailure,
  type WasmComponentReader,
} from "./WasmComponentReader.js";
import { decodeSort } from "./WasmComponentTypes.js";

const COMPONENT_NAME = "component-name";
type ComponentNames = NonNullable<DecodedComponent["names"]>;
type NameRange = ComponentNames["range"];

const decodeNameSubsection = (
  names: ComponentNames,
  id: number,
  sub: WasmComponentReader,
  start: number,
): void => {
  if (id === 0) {
    names.component = sub.name("component name");
    sub.expectEnd("component name subsection");
    return;
  }
  if (id !== 1)
    throw sub.unsupported(
      `Unknown component-name subsection ${String(id)}`,
      start,
    );
  const sort = decodeSort(sub, { scopes: [], features: new Set(), depth: 0 });
  const count = sub.count("name map");
  const entries: ComponentNames["sorts"][number]["names"] = [];
  names.sorts.push({ sort, names: entries });
  for (let index = 0; index < count; index += 1)
    entries.push({
      index: sub.u32("named index"),
      name: sub.name("index name"),
    });
  sub.expectEnd("sort name subsection");
};

export const decodeCustomSection = (
  component: DecodedComponent,
  reader: WasmComponentReader,
  recordFailure: (
    range: NameRange,
    failure: WasmComponentFormatFailure,
  ) => void,
): void => {
  const range = { start: reader.offset, end: reader.end };
  const name = reader.name("custom section name");
  component.custom_sections.push({ name, range });
  if (name !== COMPONENT_NAME) return;
  const names: ComponentNames = {
    range,
    status: "decoded",
    reason: null,
    component: null,
    sorts: [],
  };
  component.names = names;
  while (!reader.atEnd) {
    const start = reader.offset;
    let end = range.end;
    try {
      reader.budget.take(1);
      const id = reader.byte("name subsection id");
      const size = reader.u32("name subsection size");
      const subsection = reader.sub(size, "name subsection");
      end = subsection.end;
      decodeNameSubsection(names, id, subsection, start);
    } catch (cause: unknown) {
      if (!isWasmComponentFormatFailure(cause)) throw cause;
      if (cause.kind === "malformed") {
        names.status = "invalid";
        names.reason = cause.message;
      } else if (names.status === "decoded") {
        names.status = "partial";
        names.reason = cause.message;
      }
      recordFailure({ start, end }, cause);
      if (end === range.end) return;
    }
  }
};
