import assert from "node:assert/strict";
import test from "node:test";
import { findEmbeddedCabinets, parseCabinetListing } from "./extract-bios.mjs";

test("finds only embedded cabinets whose declared range fits the input", () => {
  const input = Buffer.alloc(128);
  input.write("MSCF", 8, "ascii");
  input.writeUInt32LE(36, 16);
  input.write("MSCF", 48, "ascii");
  input.writeUInt32LE(100, 56);
  input.write("MSCF", 112, "ascii");

  assert.deepEqual(findEmbeddedCabinets(input), [{ offset: 8, size: 36 }]);
});

test("requires binary input when scanning cabinet signatures", () => {
  assert.throws(() => findEmbeddedCabinets("not bytes"), {
    name: "TypeError",
    message: "Input must be a Buffer.",
  });
});

test("selects flat .bin cabinet entries and ignores other or nested files", () => {
  const listing = [
    "Microsoft (R) File Expansion Utility",
    "C:\\Temp\\cabinet.cab: HPBIOSUPDREC.exe",
    "C:\\Temp\\cabinet.cab: L71_0149.bin",
    "C:\\Temp\\cabinet.cab: BIOSUpdate\\other.bin",
    "25 files total.",
  ].join("\n");

  assert.deepEqual(parseCabinetListing(listing), ["L71_0149.bin"]);
});

test("deduplicates repeated BIOS image names from a cabinet listing", () => {
  const listing = [
    "C:\\Temp\\cabinet.cab: L71_0149.bin",
    "C:\\Temp\\cabinet.cab: L71_0149.bin",
  ].join("\n");

  assert.deepEqual(parseCabinetListing(listing), ["L71_0149.bin"]);
});
