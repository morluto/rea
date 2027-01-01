import { ParseFailureError } from "../../domain/parseFailure.js";

export type WindowsShortcutSelectedBoundary =
  | "id_list_items"
  | "extra_data_blocks"
  | "string_bytes";

export class WindowsShortcutResourceFailure extends ParseFailureError<"limit"> {
  declare readonly failure: ParseFailureError<"limit">["failure"] & {
    readonly limit: { readonly name: WindowsShortcutSelectedBoundary };
  };

  constructor(
    boundary: WindowsShortcutSelectedBoundary,
    maximum: number,
    detail: string,
  ) {
    super({
      kind: "limit",
      format: "windows-shortcut",
      detail,
      limit: { name: boundary, maximum },
    });
    this.name = "WindowsShortcutResourceFailure";
  }
}
