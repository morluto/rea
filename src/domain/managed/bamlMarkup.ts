import { decodeLimit } from "../parseFailure.js";
import { BAML_FORMAT, type BamlElement } from "./baml.js";

export interface ElementFrame {
  readonly kind: "element";
  readonly element: BamlElement;
  readonly bindingTarget: string | null;
  readonly placement: "argument" | "key" | "binding" | undefined;
  readonly arguments: string[];
  readonly propertyElements: {
    readonly property: string;
    readonly value: string | ElementFrame;
  }[];
}

export const shortName = (fullName: string): string =>
  fullName.slice(fullName.lastIndexOf(".") + 1);

export const extensionTag = (fullName: string): string =>
  shortName(fullName)
    .replace(/Extension$/u, "")
    .replace(/^(Static|Type)$/u, "x:$1");

export const createBamlTextBudget = (maximum: number) => {
  let used = 0;
  const check = (total: number, field?: string): void => {
    if (total > maximum)
      throw decodeLimit(
        BAML_FORMAT,
        `The report needs more than max_text_bytes=${String(maximum)} bytes of text`,
        { name: "max_text_bytes", maximum },
        field === undefined ? {} : { field },
      );
  };
  const charge = (...values: readonly (string | null | undefined)[]): void => {
    for (const value of values)
      if (value !== null && value !== undefined)
        used += Buffer.byteLength(value, "utf8");
    check(used);
  };
  const extensionText = (frame: ElementFrame): string => {
    let total = used;
    const parts: string[] = [];
    const emit = (piece: string) => {
      total += Buffer.byteLength(piece, "utf8");
      check(total, "extension");
      parts.push(piece);
    };
    const stack: { frame: ElementFrame; next: number }[] = [];
    const open = (child: ElementFrame) => {
      emit("{");
      emit(extensionTag(child.element.type));
      stack.push({ frame: child, next: 0 });
    };
    open(frame);
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      const { element, arguments: args, propertyElements } = top.frame;
      const index = top.next++;
      const named = index - args.length;
      if (named >= element.properties.length + propertyElements.length) {
        emit("}");
        stack.pop();
        continue;
      }
      emit(index === 0 ? " " : ", ");
      if (named < 0) {
        emit(args[index]!);
        continue;
      }
      const { property, value } =
        element.properties[named] ??
        propertyElements[named - element.properties.length]!;
      emit(shortName(property));
      emit("=");
      if (typeof value === "object" && value !== null) open(value);
      else emit(value ?? "?");
    }
    return parts.join("");
  };
  return { charge, extensionText };
};
