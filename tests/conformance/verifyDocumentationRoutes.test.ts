import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { verifyDocumentationRoutes } from "../../scripts/verify-documentation-routes.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

it.each([
  ["valid", "", null],
  ["missing page", '<a href="/rea/missing-6.2">missing</a>', /missing-6\.2/u],
  [
    "missing anchor",
    '<a href="/rea/migration-6.2#missing">missing</a>',
    /missing rendered anchor/u,
  ],
  [
    "missing image",
    '<a href="/rea/chart.svg">published page</a><img src="/rea/chart.svg">',
    /chart\.svg/u,
  ],
] as const)(
  "verifies dotted document routes and exact published assets: %s",
  async (scenario, extraLink, error) => {
    const root = await createTestTempDirectory("rea-verify-doc-routes-");
    const published = join(root, ".vitepress", "dist");
    await mkdir(published, { recursive: true });
    const edit = (name: string) =>
      `<a href="https://github.com/morluto/rea/edit/main/docs/${name}.md">edit</a>`;
    // When both paths exist, validating the exact asset must never read its
    // HTML namesake as the destination and check its deliberately absent anchor.
    await Promise.all([
      writeFile(join(root, "migration-6.2.md"), ""),
      writeFile(join(root, "chart.svg.md"), ""),
      writeFile(
        join(published, "migration-6.2.html"),
        edit("migration-6.2") + '<div id="current"></div>',
      ),
      writeFile(join(published, "chart.svg.html"), edit("chart.svg")),
      ...(scenario === "missing image"
        ? []
        : [writeFile(join(published, "chart.svg"), '<svg id="plot"></svg>')]),
      writeFile(
        join(published, "index.html"),
        '<a href="/rea/migration-6.2#current">guide</a>' +
          (scenario === "missing image"
            ? ""
            : '<a href="/rea/chart.svg#plot">chart</a>') +
          extraLink,
      ),
    ]);
    const result = verifyDocumentationRoutes(root, ["migration-6.2"]);
    if (error === null) {
      await expect(result).resolves.toMatchObject({
        ok: true,
        distinct_internal_targets_and_anchors: 2,
      });
    } else {
      await expect(result).rejects.toThrow(error);
    }
  },
);
