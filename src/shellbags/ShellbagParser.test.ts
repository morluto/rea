import { describe, expect, it } from "vitest";
import {
  decodeFatDateTime,
  parseMruListEx,
  parseShellItemList,
} from "./ShellbagParser.js";

const provenance = {
  hivePath: "C:\\offline\\NTUSER.DAT",
  rootKey: "Software\\Microsoft\\Windows\\Shell",
  keyPath: "Software\\Microsoft\\Windows\\Shell\\BagMRU",
  valueName: "0",
};

describe("ShellBag ShellItem parsing", () => {
  it("stops on an empty list terminator", () => {
    const result = parseShellItemList(Uint8Array.of(0, 0), provenance);
    expect(result.records).toEqual([]);
  });

  it("parses an ANSI filesystem item", () => {
    const item = Uint8Array.of(
      17, 0, 0x31, 0,
      0, 0, 0, 0,
      0, 0, 0, 0,
      68, 111, 99, 115, 0,
    );
    const list = Uint8Array.from([...item, 0, 0]);
    const result = parseShellItemList(list, provenance);
    expect(result.records[0]?.shellItemKind).toBe("filesystem-ansi");
    expect(result.records[0]?.decodedName).toBe("Docs");
  });

  it("retains truncated and bad-size items without throwing", () => {
    const tooLarge = parseShellItemList(Uint8Array.of(10, 0, 0x31), provenance);
    expect(tooLarge.warnings).toContain("TRUNCATED_SHELL_ITEM");
    expect(tooLarge.truncatedItems).toBe(1);

    const badSize = parseShellItemList(Uint8Array.of(2, 0, 0x31), provenance);
    expect(badSize.truncatedItems).toBe(1);
    expect(badSize.records[0]?.warnings).toContain("TRUNCATED_SHELL_ITEM");
  });

  it("emits unknown items with raw evidence", () => {
    const list = Uint8Array.of(4, 0, 0xa0, 0, 0, 0);
    const result = parseShellItemList(list, provenance);
    expect(result.records[0]?.shellItemKind).toBe("unknown");
    expect(result.records[0]?.warnings).toContain("UNKNOWN_SHELL_ITEM_TYPE");
    expect(result.records[0]?.rawBytes).toBeTruthy();
  });

  it("parses MRU order separately from timestamps", () => {
    const mru = Uint8Array.of(
      2, 0, 0, 0,
      0, 0, 0, 0,
      255, 255, 255, 255,
    );
    expect(parseMruListEx(mru).mruOrder).toEqual([2, 0]);

    const timestamp = decodeFatDateTime(0x41, 0, 0, "modified");
    expect(timestamp?.value).toBe("1980-02-01T00:00:00.000Z");
  });
});
