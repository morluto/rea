import { expect, it } from "vitest";
import { elfHardeningFixture } from "./BinaryHardening.fixture.js";
import { readElfHardening } from "./ElfHardening.js";

const EM_PPC64 = 21;

const inspectImport = (name: string) => {
  const bytes = elfHardeningFixture({
    machine: EM_PPC64,
    little: true,
    fortify: true,
    fortifyName: name,
  });
  return {
    offset: bytes.indexOf(`${name}\0`, 0, "latin1"),
    row: readElfHardening(bytes).rows.find(
      ({ property }) => property === "fortify",
    ),
  };
};

it.each([
  "__asprintf_chkieee128",
  "__dprintf_chkieee128",
  "__fprintf_chkieee128",
  "__fwprintf_chkieee128",
  "__obstack_printf_chkieee128",
  "__obstack_vprintf_chkieee128",
  "__printf_chkieee128",
  "__snprintf_chkieee128",
  "__sprintf_chkieee128",
  "__swprintf_chkieee128",
  "__syslog_chkieee128",
  "__vasprintf_chkieee128",
  "__vdprintf_chkieee128",
  "__vfprintf_chkieee128",
  "__vfwprintf_chkieee128",
  "__vprintf_chkieee128",
  "__vsnprintf_chkieee128",
  "__vsprintf_chkieee128",
  "__vswprintf_chkieee128",
  "__vsyslog_chkieee128",
  "__vwprintf_chkieee128",
  "__wprintf_chkieee128",
])("reports the glibc ppc64le import %s as FORTIFY", (name) => {
  const { offset, row } = inspectImport(name);
  expect(row).toMatchObject({
    state: "enabled",
    confidence: "observed",
    basis: expect.stringContaining(name),
    location: { offset },
  });
});

it.each([
  "__printfieee128",
  "__strtoieee128_l",
  "__pointer_chk_guard",
  "printf_chkieee128",
  "__printf_chkieee128_l",
])("does not treat %s as a FORTIFY import", (name) => {
  expect(inspectImport(name).row).toMatchObject({
    state: "unknown",
    location: null,
  });
});
