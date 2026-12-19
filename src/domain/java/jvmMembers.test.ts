import { expect, it } from "vitest";
import {
  javaClassFile,
  javaClassFileWithOverloads,
} from "../../../tests/fixtures/javaClassFile.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../analysisView/analysisViewErrors.js";
import { jvmMemberFlagNames } from "./jvmAccessFlags.js";
import { parseJvmClassMetadata } from "./jvmClassFile.js";
import { JvmMemberPage } from "./jvmMembers.js";

it("preserves every declaration when repeated constant-pool text fills a page", () => {
  const base = javaClassFile(65_535).subarray(0, -14);
  base.writeUInt16BE(7, 8);
  const fields = 24;
  const structure = [0x21, 1, 3, 0, fields];
  for (let index = 0; index < fields; index += 1) structure.push(0x41, 5, 6, 0);
  structure.push(0, 0);
  const body = Buffer.alloc(structure.length * 2);
  structure.forEach((value, index) => body.writeUInt16BE(value, index * 2));
  const bytes = Buffer.concat([base, Buffer.from([1, 0, 1, 73]), body]);
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null)
    throw new Error("Expected structurally complete JVM class");
  const read = (offset: number) => {
    const page = new JvmMemberPage(
      { table: "fields", offset, limit: fields },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  const first = read(0);
  expect(first.byte_limited).toBe(true);
  expect(first.items[0]?.access_flag_names).toEqual(["public", "volatile"]);
  expect(first.items[0]?.name).toHaveLength(65_535);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(first.coverage.next_offset).toBe(first.items.length);
  const second = read(first.coverage.next_offset!);
  expect(second.coverage.exhausted).toBe(true);
  expect([...first.items, ...second.items].map(({ index }) => index)).toEqual(
    Array.from({ length: fields }, (_, i) => i),
  );
});

it("interprets overlapping flag bits by table and class-file version", () => {
  expect(jvmMemberFlagNames("fields", 0xc0, 65)).toEqual([
    "volatile",
    "transient",
  ]);
  expect(jvmMemberFlagNames("methods", 0xc0, 65)).toEqual([
    "bridge",
    "varargs",
  ]);
  for (const major of [45, 46, 52, 60, 61, 69])
    expect(jvmMemberFlagNames("methods", 0x0800, major)).toEqual(
      major >= 46 && major <= 60 ? ["strict"] : [],
    );
});

it("distinguishes unknown matches from known mismatches and unfiltered text", () => {
  const bytes = javaClassFileWithOverloads();
  const pos = bytes.indexOf("read");
  expect(pos).toBeGreaterThan(0);
  bytes[pos] = 0;
  const identity = parseJvmClassMetadata(bytes);
  if (identity === null)
    throw new Error("Expected structurally complete JVM class");
  const query = (filter: { name?: string; descriptor?: string }) => {
    const page = new JvmMemberPage(
      { table: "methods", offset: 0, limit: 1, ...filter },
      identity,
    );
    expect(parseJvmClassMetadata(bytes, page)).toEqual(identity);
    return page.result();
  };
  expect(query({ name: "Read" })).toMatchObject({
    items: [{ index: 1, name: "Read" }],
    filter_coverage: { table_total: 3, unresolved: 2 },
    limitations: [expect.stringContaining("Omit the filters")],
  });
  expect(query({ name: "read", descriptor: "(I)I" })).toMatchObject({
    items: [],
    filter_coverage: { table_total: 3, unresolved: 1 },
    coverage: { total: 0, exhausted: true },
  });
  expect(query({ name: "read", descriptor: "()V" })).toMatchObject({
    items: [],
    filter_coverage: { unresolved: 0 },
    limitations: [],
  });
  expect(query({ descriptor: "()I" })).toMatchObject({
    items: [{ index: 0, name: null, descriptor: "()I" }],
    coverage: { total: 2, next_offset: 1 },
    filter_coverage: { unresolved: 0 },
    limitations: [expect.stringContaining("Null names")],
  });
});
