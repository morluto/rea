import { createHash } from "node:crypto";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

/** File name whose components the default fixture's WHEEL tags agree with. */
export const PYTHON_WHEEL_FIXTURE_NAME =
  "demo_pkg-1.2.3-cp312-cp312-manylinux_2_17_x86_64.whl";

export const PYTHON_WHEEL_FIXTURE_DIST_INFO = "demo_pkg-1.2.3.dist-info";

const METADATA = `Metadata-Version: 2.1
Name: demo-pkg
Version: 1.2.3
Summary: A tiny fixture distribution.
License-Expression: MIT
Requires-Python: >=3.9
Requires-Dist: requests>=2.0
Requires-Dist: rich; extra == "cli"
Provides-Extra: cli

Requires-Dist: this-line-is-description-body
`;

const WHEEL = `Wheel-Version: 1.0
Generator: fixture (1.0)
Root-Is-Purelib: false
Tag: cp312-cp312-manylinux_2_17_x86_64
`;

const ENTRY_POINTS = `# console commands
[console_scripts]
demo = demo_pkg.cli:main

[demo.plugins]
extra = demo_pkg.plugins:Extra [cli]
`;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The RECORD hash field for these bytes: `algorithm=urlsafe-base64-nopad`. */
export const pythonWheelRecordHash = (
  bytes: Uint8Array,
  algorithm = "sha256",
): string =>
  `${algorithm}=${createHash(algorithm).update(bytes).digest("base64url")}`;

export interface PythonWheelFixtureOptions {
  /** Replace or add members by logical path; `null` removes a default member. */
  readonly members?: Readonly<Record<string, string | Uint8Array | null>>;
  /** Exact RECORD text. Omitted: a correct row for every member. */
  readonly record?: string | null;
  /** Edit the generated RECORD rows (path, hash, size) before they are written. */
  readonly editRecord?: (
    rows: readonly (readonly [string, string, string])[],
  ) => readonly (readonly [string, string, string])[];
  /** The .dist-info directory name. */
  readonly distInfo?: string;
  /** Compress members with deflate instead of storing them. */
  readonly deflate?: boolean;
}

/** Inert wheel ZIP: a package, a native extension placeholder, and .dist-info. */
export const pythonWheelFixture = async (
  options: PythonWheelFixtureOptions = {},
): Promise<Uint8Array> => {
  const distInfo = options.distInfo ?? PYTHON_WHEEL_FIXTURE_DIST_INFO;
  const members = new Map<string, Uint8Array>([
    ["demo_pkg/__init__.py", encode('"""Fixture package."""\n')],
    ["demo_pkg/cli.py", encode("def main():\n    return 0\n")],
    [
      "demo_pkg/_speedups.cpython-312-x86_64-linux-gnu.so",
      Uint8Array.from([0x7f, 0x45, 0x4c, 0x46]),
    ],
    [`${distInfo}/METADATA`, encode(METADATA)],
    [`${distInfo}/WHEEL`, encode(WHEEL)],
    [`${distInfo}/entry_points.txt`, encode(ENTRY_POINTS)],
  ]);
  for (const [path, value] of Object.entries(options.members ?? {}))
    if (value === null) members.delete(path);
    else members.set(path, typeof value === "string" ? encode(value) : value);
  const recordPath = `${distInfo}/RECORD`;
  let record = options.record;
  if (record === undefined) {
    const rows: (readonly [string, string, string])[] = [
      ...[...members].map(
        ([path, bytes]) =>
          [path, pythonWheelRecordHash(bytes), String(bytes.length)] as const,
      ),
      [recordPath, "", ""],
    ];
    record = (options.editRecord?.(rows) ?? rows)
      .map((row) =>
        row
          .map((field) =>
            /[",\r\n]/u.test(field)
              ? `"${field.replaceAll('"', '""')}"`
              : field,
          )
          .join(","),
      )
      .join("\n")
      .concat("\n");
  }
  if (record !== null) members.set(recordPath, encode(record));
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [path, bytes] of members)
    await writer.add(path, new Uint8ArrayReader(bytes), {
      level: options.deflate === true ? 6 : 0,
    });
  return writer.close();
};
