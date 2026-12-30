import { expect, it } from "vitest";

import { countKeyedFirstMatches } from "../../../scripts/verify/keyed-first-match.mjs";

it.each([
  "sections.find((section) => section.name === wanted)",
  "headers.value.findLast((program) => program.type === PT_DYNAMIC)",
  "table.find((entry: Entry) => entry.tag === TAG.context3)",
  "items.find(item => item.cmd === LC.UUID)",
  "available.find(({ name }) => name === normalized)",
  "rows.find(({ offset, name }) => name === target)",
  "rows.find(({ offset, type }: Row) => type === wanted)",
  "directory.sections\n  .filter(\n    (section) =>\n      section.type === SHT_DYNAMIC && section.file_backed,\n  )\n  .map((section) => section.offset)[0]",
  "rows.filter(({ type }) => type === wanted).map(convert)[0]",
  "rows.filter((row) => row.name === wanted)[0]",
  "rows.filter((row) => row.name === wanted && /[)]/u.test(row.name))[0]",
  "rows.filter((row) => row.name === wanted && /\\(/u.test(row.name))[0]",
  'rows.filter((row) => row.name === wanted).map((row) => row.name.replace(/\\)/u, ""))[0]',
  "rows.filter((row) => row.name === wanted).at(0)",
  "rows.filter(({ type }) => type === wanted).map(convert).at(0)",
  "rows.filter((row) => row.name === wanted).at( 0 )",
  "rows.filter((row) => row.name === wanted)?.[0]",
  "rows.filter((row) => row.name === wanted)?.[ 0 ]",
  "rows.filter((row) => row.name === wanted)?.at(0)",
  "rows.filter((row) => row.name === wanted)![0]",
  "rows.filter((row) => row.name === wanted)?.map((row) => row.value)[0]",
  "rows.filter((row) => row.name === wanted).map(convert)![0]",
  "rows.filter(({ type }) => type === wanted)?.map(convert)?.[0]",
  "rows.filter((row) => row.name === wanted).shift()",
  "rows.filter((row) => row.name === wanted)?.shift()",
  "rows.filter((row) => row.name === wanted)!.shift()",
  "rows.filter((row) => row.name === wanted).shift( )",
  "rows.filter((row) => row.name === wanted).map(convert).shift()",
  "rows.filter(({ type }) => type === wanted)?.map(convert)?.shift()",
  "rows.find((row) => wanted === row.name)",
  "rows.find((row) => wanted === row.name && row.valid)",
  'rows.find((row) => ".text" === row.name)',
  "rows.find((row) => getWanted() === row.name)",
  "rows.find((row) => getWanted<Config, string>() === row.name)",
  'rows.find((row) => `.${getWanted(kind === "CODE")}` === row.name)',
  'rows.filter(({ name }) => getWanted(kind === "CODE") === name).at(0)',
  "rows.find((row) => names[index] === row.name)",
  "headers.value.findLast((program) => PT_DYNAMIC === program.type)",
  "rows.filter((row) => wanted === row.name)[0]",
  "rows.filter((row) => wanted === row.name)?.[0]",
  "rows.filter((row) => wanted === row.name).at(0)",
  "rows.find(({ name }) => wanted === name)",
  "rows.filter(({ type }) => wanted === type).shift()",
  "rows.find((row) => row?.name === wanted)",
  "rows.filter((row) => row?.tag === wanted)?.at(0)",
  "rows.find((row) => row?.type === wanted)",
  "rows.filter(({ name }) => name === wanted)?.at(0)",
  "rows.find((row): boolean => row.name === wanted)",
  "rows.find((row): row is Row => row.name === wanted)",
  "rows.find((row): ReturnType<(value: Row) => boolean> => row.name === wanted)",
  "rows.find((row,): boolean => row.name === wanted)",
  "rows.filter(<T extends { name: string }>({ name }: T): boolean => name === wanted).at(0)",
  "rows.filter((row): boolean => row.name === wanted).at(0)",
  "rows.filter(({ name }): name is string => name === wanted)[0]",
  "rows.find((row) => { return row.name === wanted; })",
  "rows.filter((row): row is Row => { return row.name === wanted; }).at(0)",
  "rows.filter(({ type }) => { return type === wanted; }).shift()",
  "rows.find((row) => row.name! === wanted)",
  "rows.find((row) => wanted === row.name!)",
  "rows.find((row) => row!.name === wanted)",
  "rows.find((row) => row?.name! === wanted)",
  "rows.filter(({ type }) => type! === wanted).at(0)",
  "Object.entries(LIMIT_CONTROLS).find(([name]) => name === boundary)?.[1] ?? []",
  "rows.find(([name]) => name === wanted)",
  "rows.find(([name]) => wanted === name)",
  "rows.filter(([tag]) => tag === wanted)[0]",
  "rows.filter(([type]) => wanted === type).at(0)",
])("counts the first-match lookup %j", (source) => {
  expect(countKeyedFirstMatches(source)).toBe(1);
});

it.each([
  "rows.filter((row) => row.type === PT_LOAD)",
  "rows.filter((row) => row.type === TYPE).map((row) => parse(row)[0])",
  "rows.filter((row) => row.type === TYPE && row.parts[0]).map(parse)",
  "segments.find((segment) => segment.fileoff === 0n)",
  "named(name).find((candidate) => (candidate.flags & SHF_ALLOC) !== 0n)",
  "rows.find(({ name: label }) => name === label)",
  "rows.some((row) => row.name === wanted)",
  "rows.filter((row) => row.name === wanted).at(-1)",
  "rows.filter((row) => row.name === wanted).at(1)",
  "rows.filter((row) => row.name === wanted)?.[1]",
  "rows.filter((row) => row.name === wanted)!.at(-1)",
  "rows.filter((row) => row.name === wanted) != null",
  "rows.filter((row) => row.name === wanted)\n![0]",
  "rows.filter((row) => row.name === wanted).map(convert)\n![0]",
  "rows.find((row) => wanted === row.id)",
  "rows.find(({ id }) => wanted === id)",
  "rows.find((row) => wanted !== row.name)",
  "rows.find((row) => wanted == row.name)",
  "rows.find((row) => wanted === row.name.length)",
  "rows.find((row) => wanted === row.name .length)",
  'const sample = "rows.find((row) => row.name === wanted)";',
  'const sample = ["rows.find((row): boolean", (row) => row.name === wanted];',
  "rows.find((row) => feature && wanted === row.name)",
  "rows.find((row) => wanted === row.name[0])",
  "rows.find(({ name }) => wanted === name())",
  "rows.filter((row) => wanted === row.name + suffix).shift()",
  "rows.filter((row) => wanted === row.name)",
  "rows.some((row) => wanted === row.name)",
  "rows.filter((row) => row?.name === wanted).at(-1)",
  "rows.find((row): boolean => row.name !== wanted)",
  "rows.filter((row): boolean => row.name === wanted)",
  "rows.find((row) => { return row.valid; })",
  "rows.filter((row) => { return row.name === wanted; })",
  "rows.find((row) => { return\nrow.name === wanted; })",
  "rows.find((row) => { row.name === wanted; })",
  "rows.find((row) => row.name! !== wanted)",
  "rows.find((row) => row.name! == wanted)",
  "rows.find((row) => row.valid! === wanted)",
  "rows.find(([name]) => name !== wanted)",
  "rows.find(([name]) => value === wanted)",
  "rows.find(([name]) => wanted === name.length)",
  "rows.find(([label]) => label === wanted)",
  "rows.find(([...name]) => name === wanted)",
])("does not count %j", (source) => {
  expect(countKeyedFirstMatches(source)).toBe(0);
});

it("counts predicates with explicit return types", () => {
  expect(
    countKeyedFirstMatches(
      [
        "rows",
        "  .find(",
        "    (row): row is Row => row.name === wanted,",
        "  )",
      ].join("\n"),
    ),
  ).toBe(1);
  expect(
    countKeyedFirstMatches(
      "rows.findLast(({ name }): name is string => wanted === name)",
    ),
  ).toBe(1);
  expect(
    countKeyedFirstMatches(
      "rows.filter((row): boolean => row.name === wanted).shift()",
    ),
  ).toBe(1);
});

it("counts .at(0) after a multiline filter and mapping step", () => {
  expect(
    countKeyedFirstMatches(
      [
        "rows",
        "  .filter(",
        "    (row) =>",
        "      row.name === wanted,",
        "  )",
        "  .map((row) => row.value)",
        "  .at(0);",
      ].join("\n"),
    ),
  ).toBe(1);
});

it("counts each lookup in a file", () => {
  expect(
    countKeyedFirstMatches(
      [
        "const a = rows.find((row) => row.name === first);",
        "const b = rows.filter(({ tag }) => tag === second)[0];",
        "const c = rows.filter((row) => row.type === third).map(pick).shift();",
        "const d = rows.filter((row) => row.name === last).map(pick);",
      ].join("\n"),
    ),
  ).toBe(3);
});
