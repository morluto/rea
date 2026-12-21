import { expect, it } from "vitest";
import { suggestCommand } from "../../../src/cli/commandSuggestion.js";

it("keeps the first suggestion on tied scores across match kinds", () => {
  const prefix = "rea" + "x".repeat(101);
  expect(suggestCommand("REA", ["xrea", prefix])).toBe("xrea");
  expect(suggestCommand("REA", [prefix, "xrea"])).toBe(prefix);
  expect(suggestCommand("rea", ["rex", "red"])).toBe("rex");
});

it("scores lowercased names but keeps the original input threshold", () => {
  expect(suggestCommand("İ", ["ix", "İz"])).toBe("İz");
  expect(suggestCommand("İİİİ", ["İİi"])).toBeUndefined();
});

it.each([
  ["inspect-macho", "inspect-macho-function-starts"],
  ["inspect-desktop-application", "inspect-desktop-application-state"],
])("prefers a case correction for %s to a longer command", (name, longer) => {
  expect(suggestCommand(name.toUpperCase(), [name, longer])).toBe(name);
  expect(suggestCommand(name.toUpperCase(), [longer, name])).toBe(name);
});


it("returns undefined for empty or whitespace-only input", () => {
  expect(suggestCommand("", ["adb", "ghidra"])).toBeUndefined();
  expect(suggestCommand("   ", ["adb", "a b"])).toBeUndefined();
});
