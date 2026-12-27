import {
  mkdir,
  readFile,
  readlink,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createHistoricalSourceSummary } from "../../../src/domain/referenceSourceSummary.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { referenceSourceGraph } from "../../support/referenceSourceResourceScope.js";

const expectedLink = (
  path: string,
  target: string,
  state: "internal" | "external" | "missing",
) => expect.objectContaining({ path, target, target_state: state });

it.skipIf(process.platform === "win32")(
  "resolves source symlink targets through native traversal across retargeting and missing files",
  async () => {
    const root = await createTestTempDirectory("rea-reference-native-links-");
    const outside = await createTestTempDirectory(
      "rea-reference-link-outside-",
    );
    for (const directory of [
      join(root, "first"),
      join(root, "second"),
      outside,
    ]) {
      await mkdir(join(directory, "deep"), { recursive: true });
      await writeFile(
        join(directory, "source.js"),
        "export const selected = true;\n",
      );
    }
    await writeFile(join(root, "source.js"), "export const decoy = true;\n");
    const alias = join(root, "alias");
    await symlink(join(root, "first/deep"), alias);
    await symlink("alias/../source.js", join(root, "selected.js"));
    await symlink("alias/../../source.js", join(root, "parent.js"));
    await symlink("absent/../source.js", join(root, "missing-parent.js"));
    await symlink("source.js/", join(root, "directory-required.js"));
    await symlink("source.js/..", join(root, "file-parent.js"));
    await symlink("source.js/../source.js", join(root, "file-parent-child.js"));
    const run = () => referenceSourceGraph(root);
    const first = await run();
    expect(first.entries).toEqual(
      expect.arrayContaining([
        expectedLink("selected.js", "first/source.js", "internal"),
        expectedLink("parent.js", "source.js", "internal"),
        expectedLink(
          "missing-parent.js",
          `${root}/absent/../source.js`,
          "missing",
        ),
        expectedLink("directory-required.js", `${root}/source.js/`, "missing"),
        expectedLink("file-parent.js", `${root}/source.js/..`, "missing"),
        expectedLink(
          "file-parent-child.js",
          `${root}/source.js/../source.js`,
          "missing",
        ),
      ]),
    );
    await unlink(alias);
    await symlink(join(root, "second/deep"), alias);
    const second = await run();
    expect(second.entries).toContainEqual(
      expectedLink("selected.js", "second/source.js", "internal"),
    );
    await unlink(join(root, "second/source.js"));
    const missing = await run();
    expect(missing.entries).toContainEqual(
      expectedLink("selected.js", "second/source.js", "missing"),
    );
    await unlink(alias);
    await symlink(join(outside, "deep"), alias);
    const external = await run();
    expect(external.entries).toContainEqual(
      expectedLink("selected.js", join(outside, "source.js"), "external"),
    );
    expect(
      external.entries
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.path),
    ).toEqual(["first/source.js", "source.js"]);
    expect(await readlink(join(root, "selected.js"))).toBe(
      "alias/../source.js",
    );
    expect(await readFile(join(root, "source.js"), "utf8")).toBe(
      "export const decoy = true;\n",
    );
  },
);

for (const target of ["sub/missing", "sub/missing/", "sub/"]) {
  it.skipIf(process.platform === "win32")(
    `retains relocated source commitments for ${target}`,
    async () => {
      const work = await createTestTempDirectory("rea-reference-relocation-");
      const commitments = [];
      for (const side of ["left", "right"]) {
        const root = join(work, side);
        await mkdir(join(root, "sub"), { recursive: true });
        await writeFile(join(root, "sub", "keep.txt"), "keep\n");
        await symlink(target, join(root, "link"));
        const { manifest } = createHistoricalSourceSummary(
          await referenceSourceGraph(root),
          2,
        );
        commitments.push(manifest);
        expect(await readlink(join(root, "link"))).toBe(target);
      }
      expect(commitments[0]).toEqual(commitments[1]);
    },
  );
}
