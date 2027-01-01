import { expect, it } from "vitest";

import { OFFICIAL_TOOL_CONTRACTS } from "../../contracts/officialToolContracts.js";
import { byteSignatureResultSchema } from "./byteSignature.js";

const UNIQUE = {
  address: "0x1000",
  procedure: { address: "0x1000", name: "main" },
  status: "unique",
  pattern: "e8????????c3",
  mask: null,
  length: 6,
  limited_by: null,
  variable_bytes: [{ offset: 1, length: 4, reason: "pc_relative" }],
  competing: [],
  competing_total: 0,
  searched_bytes: 4096,
  skipped_blocks: [],
};
const RIVAL = { address: "0x2000", procedure: null };
const AMBIGUOUS = {
  ...UNIQUE,
  status: "ambiguous",
  limited_by: "code_end",
  competing: [RIVAL],
  competing_total: 1,
};

it.each([
  { name: "a unique signature", value: UNIQUE, accepted: true },
  { name: "an ambiguous signature", value: AMBIGUOUS, accepted: true },
  {
    name: "a unique claim with a competitor",
    value: { ...AMBIGUOUS, status: "unique" },
    accepted: false,
  },
  {
    name: "an unlisted competitor",
    value: { ...AMBIGUOUS, competing_total: 2 },
    accepted: false,
  },
  {
    name: "its own address as a competitor",
    value: { ...AMBIGUOUS, competing: [{ ...RIVAL, address: "0x1000" }] },
    accepted: false,
  },
  {
    name: "a length that disagrees with the pattern",
    value: { ...UNIQUE, length: 5 },
    accepted: false,
  },
  {
    name: "a mask of another length",
    value: { ...UNIQUE, mask: "ff" },
    accepted: false,
  },
  {
    name: "an open byte outside the pattern",
    value: {
      ...UNIQUE,
      variable_bytes: [{ offset: 5, length: 2, reason: "relocation" }],
    },
    accepted: false,
  },
])("accepts only consistent results: $name", ({ value, accepted }) => {
  expect(byteSignatureResultSchema.safeParse(value).success).toBe(accepted);
});

it("starts at 16 bytes and refuses a minimum above the maximum", () => {
  const inputSchema = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "derive_byte_signature",
  )!.inputSchema;
  expect(inputSchema.parse({ address: "0x1000" })).toEqual({
    address: "0x1000",
    min_length: 16,
    max_length: 64,
  });
  expect(
    inputSchema.safeParse({ address: "0x1000", max_length: 8 }).error?.issues,
  ).toMatchObject([{ path: ["min_length"] }]);
});
