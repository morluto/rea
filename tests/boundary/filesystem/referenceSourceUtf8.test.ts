import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { referenceSourceGraph } from "../../support/referenceSourceResourceScope.js";

it("retains malformed source bytes without inventing decoded import targets", async () => {
  const root = await createTestTempDirectory("rea-reference-utf8-");
  const sources = new Map([
    [
      "invalid.mjs",
      Buffer.concat([
        Buffer.from('import "./caf'),
        Buffer.from([0xff]),
        Buffer.from('.js";\n'),
      ]),
    ],
    [
      "comment.ts",
      Buffer.concat([
        Buffer.from('import "./dep.js"; // '),
        Buffer.from([0xc0, 0xaf]),
      ]),
    ],
    ["valid.mjs", Buffer.from('import "./caf�.js";\n')],
    ["caf�.js", Buffer.from("export const value = 1;\n")],
    ["dep.js", Buffer.from("export const value = 2;\n")],
  ]);
  await Promise.all(
    [...sources].map(([path, bytes]) => writeFile(join(root, path), bytes)),
  );
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([
    {
      path: "comment.ts",
      parser: "utf-8",
      reason: expect.stringMatching(
        /not valid UTF-8.*import targets.*not parsed/i,
      ),
    },
    {
      path: "invalid.mjs",
      parser: "utf-8",
      reason: expect.stringMatching(
        /not valid UTF-8.*import targets.*not parsed/i,
      ),
    },
  ]);
  expect(graph.relationships).toEqual([
    {
      from_path: "valid.mjs",
      to: "caf�.js",
      kind: "imports",
      resolution: "internal",
      parse_state: "parsed",
    },
  ]);
  for (const [path, bytes] of sources)
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        content_state: "hashed",
      }),
    );
});

it.skipIf(process.platform !== "linux")(
  "reports unsupported raw POSIX filename bytes without substituting a Unicode sibling",
  async () => {
    const root = await createTestTempDirectory("rea-reference-raw-name-");
    const rawName = Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x6a, 0x73]);
    const rawPath = Buffer.concat([Buffer.from(`${root}/`), rawName]);
    await Promise.all([
      writeFile(rawPath, "RAW_FILE"),
      writeFile(join(root, "bad\ufffd.js"), "UNICODE_FILE"),
      writeFile(join(root, "good.js"), "GOOD_FILE"),
    ]);

    const graph = await referenceSourceGraph(root);
    expect(graph.inventory_state).toBe("partial");
    expect(graph.entries.map(({ path }) => path)).toEqual([
      "bad\ufffd.js",
      "good.js",
    ]);
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        path: "bad\ufffd.js",
        sha256: createHash("sha256").update("UNICODE_FILE").digest("hex"),
        size: 12,
      }),
    );
    expect(graph.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          `First raw basename bytes: ${rawName.toString("hex")}`,
        ),
      ]),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "keeps raw symlink target identities distinct from UTF-8 replacement and BOM handling",
  async () => {
    const root = await createTestTempDirectory("rea-reference-link-bytes-");
    const rawTarget = Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x73]);
    await Promise.all([
      writeFile(join(root, "bad\ufffd.ts"), "export const unicode = 1;\n"),
      symlink(rawTarget, join(root, "alias.ts")),
      writeFile(join(root, "\ufefftarget.ts"), "export const bom = 1;\n"),
      symlink("\ufefftarget.ts", join(root, "bom-alias.ts")),
    ]);

    const graph = await referenceSourceGraph(root);
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        kind: "symlink",
        path: "alias.ts",
        target: null,
        target_state: "unreadable",
        limitations: [expect.stringContaining(rawTarget.toString("hex"))],
      }),
    );
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        kind: "file",
        path: "bad\ufffd.ts",
        content_state: "hashed",
      }),
    );
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        kind: "symlink",
        path: "bom-alias.ts",
        target: "\ufefftarget.ts",
        target_state: "internal",
      }),
    );
    expect(
      Buffer.compare(
        await readlink(join(root, "alias.ts"), { encoding: "buffer" }),
        rawTarget,
      ),
    ).toBe(0);
  },
);

it.skipIf(process.platform === "win32")(
  "preserves historical literal-backslash entries and their exact owning import base",
  async () => {
    const root = await createTestTempDirectory("rea-reference-literal-paths-");
    await mkdir(join(root, "literal"));
    await mkdir(join(root, "literal\\dir"));
    const sources = new Map([
      ["literal\\name.js", "export const value = 'literal';\n"],
      ["literal/name.js", "export const value = 'slash';\n"],
      ["literal\\dir/main.js", 'import "./dep.js";\n'],
      ["literal\\dir/dep.js", "export const value = 'owned';\n"],
    ]);
    for (const [path, bytes] of sources)
      await writeFile(join(root, path), bytes);
    const graph = await referenceSourceGraph(root);
    for (const [path, bytes] of sources)
      expect(graph.entries).toContainEqual(
        expect.objectContaining({
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          content_state: "hashed",
        }),
      );
    for (const [path, bytes] of sources)
      expect(await readFile(join(root, path), "utf8")).toBe(bytes);
    expect(graph.relationships).toContainEqual({
      from_path: "literal\\dir/main.js",
      to: "literal\\dir/dep.js",
      kind: "imports",
      resolution: "internal",
      parse_state: "parsed",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "preserves an observed historical symlink target with a literal backslash",
  async () => {
    const root = await createTestTempDirectory("rea-reference-literal-link-");
    await writeFile(
      join(root, "literal\\name.js"),
      "export const value = 42;\n",
    );
    await symlink("literal\\name.js", join(root, "link.js"));
    const graph = await referenceSourceGraph(root);
    expect(await readlink(join(root, "link.js"))).toBe("literal\\name.js");
    expect(await readFile(join(root, "literal\\name.js"), "utf8")).toBe(
      "export const value = 42;\n",
    );
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        kind: "symlink",
        path: "link.js",
        target: "literal\\name.js",
        target_state: "internal",
      }),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "imports an inventory-owned POSIX UNC-looking symlink target",
  async () => {
    const root = await createTestTempDirectory("rea-reference-unc-literal-");
    const literal = "\\\\server\\share.js";
    const literalBytes = "export const value = 'literal';\n";
    const slashBytes = "export const value = 'slash';\n";
    await mkdir(join(root, "server"));
    await writeFile(join(root, literal), literalBytes);
    await writeFile(join(root, "server", "share.js"), slashBytes);
    await symlink(literal, join(root, "link.js"));
    const graph = await referenceSourceGraph(root);
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        kind: "symlink",
        path: "link.js",
        target: literal,
        target_state: "internal",
      }),
    );
    for (const [path, bytes] of [
      [literal, literalBytes],
      ["server/share.js", slashBytes],
    ]) {
      expect(graph.entries).toContainEqual(
        expect.objectContaining({
          path,
          sha256: createHash("sha256").update(bytes!).digest("hex"),
        }),
      );
      expect(await readFile(join(root, path!), "utf8")).toBe(bytes);
    }
    expect(await readlink(join(root, "link.js"))).toBe(literal);
  },
);
