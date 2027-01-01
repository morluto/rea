import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it, onTestFinished } from "vitest";

import { documentationRoutes } from "../../../scripts/documentation-routes.mjs";
import { createVerifierCommands } from "../../../scripts/lib/verify-commands.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";

const verifierFixture = async () => {
  const cwd = await createTestTempDirectory("rea-verifier-missing-output-");
  const commands = await createVerifierCommands();
  onTestFinished(() => commands.close());
  const run = (script: string, ...args: string[]) =>
    commands.exec(process.execPath, [script, ...args], {
      cwd,
      timeout: runningTestDeadline(),
    });
  return { cwd, run };
};

const copyRouteVerifier = async (cwd: string) => {
  const scripts = join(cwd, "scripts");
  await mkdir(scripts);
  const verifier = join(scripts, "verify-documentation-routes.mjs");
  for (const script of [
    "documentation-routes.mjs",
    "verify-documentation-routes.mjs",
  ])
    await copyFile(
      new URL(`../../../scripts/${script}`, import.meta.url),
      join(scripts, script),
    );
  await symlink(
    fileURLToPath(new URL("../../../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "junction",
  );
  return verifier;
};

it("explains how to build missing rendered docs and preserves missing route errors", async () => {
  const { cwd, run } = await verifierFixture();
  const verifier = await copyRouteVerifier(cwd);

  await expect(run(verifier)).rejects.toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining("Run npm run docs:build first."),
      },
    },
  });
  await mkdir(join(cwd, "docs", ".vitepress", "dist"), { recursive: true });
  const incomplete = await run(verifier).catch((cause: unknown) => cause);
  expect(incomplete).toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining("adb-device-analysis.html"),
      },
    },
  });
  expect(incomplete).toMatchObject({
    snapshot: {
      stderr: {
        text: expect.not.stringContaining("Run npm run docs:build first."),
      },
    },
  });
});

it("explains how to build the default fixture manifest and preserves caller paths", async () => {
  const { run } = await verifierFixture();
  const verifier = fileURLToPath(
    new URL(
      "../../../scripts/verify-conformance-fixtures.mjs",
      import.meta.url,
    ),
  );

  await expect(run(verifier)).rejects.toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining("Run npm run build:fixtures first."),
      },
    },
  });
  const custom = await run(verifier, "named-manifest.json").catch(
    (cause: unknown) => cause,
  );
  expect(custom).toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining("named-manifest.json"),
      },
    },
  });
  expect(custom).toMatchObject({
    snapshot: {
      stderr: {
        text: expect.not.stringContaining("Run npm run build:fixtures first."),
      },
    },
  });
});

it("checks rendered link attributes and decoded ids", async () => {
  const { cwd, run } = await verifierFixture();
  const verifier = await copyRouteVerifier(cwd);
  const dist = join(cwd, "docs", ".vitepress", "dist");
  for (const route of documentationRoutes) {
    await mkdir(join(dist, route, ".."), { recursive: true });
    await writeFile(
      join(dist, route + ".html"),
      `<a href="https://github.com/morluto/rea/edit/main/docs/${route}.md">edit</a>`,
    );
    await mkdir(join(cwd, "docs", route, ".."), { recursive: true });
    await writeFile(join(cwd, "docs", route + ".md"), "# guide\n");
  }
  const index = join(dist, "index.html");
  const check = async (html: string) => {
    await writeFile(index, html);
    return run(verifier).catch((cause: unknown) => cause);
  };
  expect(await check("<a href='does-not-exist'>Read</a>")).toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining(
          "index.html: broken rendered target does-not-exist",
        ),
      },
    },
  });
  expect(
    await check('<a href="#no-anchor">Read</a><div data-id="no-anchor"></div>'),
  ).toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining(
          "index.html: missing rendered anchor #no-anchor",
        ),
      },
    },
  });
  expect(
    await check('<a href="#manual">Read</a><div id="manual<!--note-->"></div>'),
  ).toMatchObject({
    code: 1,
    snapshot: {
      stderr: {
        text: expect.stringContaining(
          "index.html: missing rendered anchor #manual",
        ),
      },
    },
  });
  expect(
    await check(
      '<a href="#ok">Read</a><div title="<!--" id="ok"></div><!-- note -->',
    ),
  ).toMatchObject({
    stdout: expect.stringContaining('"ok":true'),
  });
  await writeFile(
    index,
    `<a href="#manual%26setup">Read</a><div id='manual&amp;setup'></div>` +
      `<a href="#manual%C2%A9setup">Read</a><div id="manual&copy;setup"></div>`,
  );
  const { stdout } = await run(verifier);
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    published_routes: documentationRoutes.length,
    physical_edit_links: documentationRoutes.length,
  });
});
