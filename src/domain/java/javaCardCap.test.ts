import { describe, expect, it } from "vitest";

import {
  parseJavaCardComponentPath,
  parseJavaCardApplets,
  parseJavaCardHeader,
} from "./javaCardCap.js";
import {
  APPLET_AID,
  javaCardApplets,
  javaCardHeader,
  PACKAGE_AID,
} from "./javaCardCap.fixture.js";

describe("Java Card CAP components", () => {
  it("recognizes component paths", () => {
    expect(
      parseJavaCardComponentPath("com/example/javacard/Header.cap"),
    ).toEqual({ directory: "com/example/javacard", name: "Header" });
    expect(parseJavaCardComponentPath("javacard/Method.capx")).toEqual({
      directory: "javacard",
      name: "Method",
    });
    for (const path of [
      "Header.cap",
      "notjavacard/Header.cap",
      "javacard/a/b.cap",
    ])
      expect(parseJavaCardComponentPath(path)).toBeUndefined();
  });

  it("reads the package identity and versions", () => {
    expect(parseJavaCardHeader(javaCardHeader())).toEqual({
      status: "read",
      format_version: "2.2",
      flags: 4,
      unknownFlags: 0,
      package: {
        aid: PACKAGE_AID,
        version: "1.5",
        name: "com/example/wallet",
      },
    });
    for (const name of [null, ""])
      expect(parseJavaCardHeader(javaCardHeader({ name }))).toMatchObject({
        package: { name: null },
      });
  });

  it("does not read the extended header layout", () => {
    expect(parseJavaCardHeader(javaCardHeader({ flags: 0x0c }))).toEqual({
      status: "unsupported",
      format_version: "2.2",
      flags: 0x0c,
      unknownFlags: 0,
      package: null,
    });
  });

  it("reports undefined header flag bits outside the documented mask", () => {
    expect(parseJavaCardHeader(javaCardHeader({ flags: 0x14 }))).toMatchObject({
      status: "read",
      flags: 0x14,
      unknownFlags: 0x10,
      package: { aid: PACKAGE_AID },
    });
    expect(parseJavaCardHeader(javaCardHeader({ flags: 0x80 }))).toMatchObject({
      status: "read",
      flags: 0x80,
      unknownFlags: 0x80,
    });
    expect(parseJavaCardHeader(javaCardHeader({ flags: 0x18 }))).toEqual({
      status: "unsupported",
      format_version: "2.2",
      flags: 0x18,
      unknownFlags: 0x10,
      package: null,
    });
  });

  it("reads applet identities and install offsets", () => {
    expect(
      parseJavaCardApplets(javaCardApplets([APPLET_AID, "a000000001"])),
    ).toEqual([
      { aid: APPLET_AID, install_method_offset: 0x10 },
      { aid: "a000000001", install_method_offset: 0x11 },
    ]);
    expect(parseJavaCardApplets(javaCardApplets([]))).toEqual([]);
  });

  it("rejects damaged components", () => {
    const magic = javaCardHeader();
    magic[3] = 0;
    const header = javaCardHeader();
    for (const bytes of [
      Buffer.alloc(0),
      magic,
      header.subarray(0, -1),
      Buffer.concat([header, Buffer.alloc(1)]),
      javaCardApplets(),
      javaCardHeader({ aid: "a0000000" }),
      javaCardHeader({ aid: "a0".repeat(17) }),
    ])
      expect(parseJavaCardHeader(bytes)).toBeUndefined();
    const count = javaCardApplets();
    count[3] = 2;
    for (const bytes of [
      count,
      header,
      javaCardApplets().subarray(0, -1),
      javaCardApplets(["a0"]),
    ])
      expect(parseJavaCardApplets(bytes)).toBeUndefined();
  });
});
