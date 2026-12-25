import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "parse5";

const routes = `
adb-device-analysis android-analysis apktool-resource-analysis apple-application-analysis
binary-diagnostics browser-observation browser-scenario-contract cli client-configuration
client-verification electron-observation evm-bytecode firmware-analysis flutter-analysis
frida-instrumentation ghidra-dos ghidra-mips ghidra-nativeaot ghidra-provider ghidra-psp
ghidra-riscv go-binaries harmony-analysis http3-capture-lab ida-provider installation
javascript-application-graph javascript-application-workflows javascript-artifact-reconstruction
javascript-recovery javascript-runtime-observation javascript-runtime-reconciliation
jeb-analysis managed-code-analysis mcp-contracts mcp-prompts migration-6.2
native-investigation packet-captures pcap-analysis process-capture raw-binary reconstruction-obligation-ledgers
reconstruction-readiness recorded-crashes releasing signal-recordings sqlite-databases
testing tool-design wasm-artifacts web-network-captures web-runtime web-source-location
website-module-trace website-script-export windows-ghidra-p0
binary-hardening desktop-application-capture desktop-application-export desktop-application-state
desktop-application-tasks desktop-build-computer desktop-build-witness ines-containers
design/limits-and-recovery linux-auditd-logs delphi-map
`
  .trim()
  .split(/\s+/u);
assert.equal(routes.length, 68);
assert.equal(new Set(routes).size, routes.length);

function renderedPage(html) {
  const destinations = [];
  const ids = new Set();
  const pending = [parse(html)];
  while (pending.length > 0) {
    const node = pending.pop();
    if ("tagName" in node) {
      const attribute = (name) =>
        node.attrs.find((attr) => attr.name === name)?.value;
      const destination =
        node.tagName === "a"
          ? attribute("href")
          : node.tagName === "img"
            ? attribute("src")
            : undefined;
      if (destination) destinations.push(destination);
      const id = attribute("id");
      if (id) ids.add(id);
    }
    if ("childNodes" in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        pending.push(node.childNodes[index]);
  }
  return { destinations, ids };
}
const documentation = resolve(
  fileURLToPath(new URL("../docs/", import.meta.url)),
);
const output = resolve(documentation, ".vitepress/dist");
await stat(output).catch((cause) => {
  if (cause?.code !== "ENOENT") throw cause;
  throw new Error(
    `Rendered documentation is missing at ${output}. Run npm run docs:build first.`,
    { cause },
  );
});
const origin = "https://documentation.invalid";
const checked = new Set();
let internalTargets = 0;
let sourceLinks = 0;
/** @type {Map<string, ReturnType<typeof renderedPage>>} */
const pageByPath = new Map();
for (const route of routes) {
  const path = resolve(output, route + ".html");
  const page = renderedPage(await readFile(path, "utf8"));
  pageByPath.set(path, page);
  const edit = physicalEditSource(page, route);
  assert.equal(basename(edit), basename(route) + ".md");
}
const htmlPages = [];
const directories = [output];
while (directories.length > 0) {
  const directory = directories.pop();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) directories.push(path);
    else if (entry.isFile() && entry.name.endsWith(".html"))
      htmlPages.push(path);
  }
}
htmlPages.sort();
const READ_CONCURRENCY = 32;
let nextPageIndex = 0;
await Promise.all(
  Array.from(
    { length: Math.min(READ_CONCURRENCY, htmlPages.length) },
    async () => {
      while (nextPageIndex < htmlPages.length) {
        const path = htmlPages[nextPageIndex++];
        if (!pageByPath.has(path))
          pageByPath.set(path, renderedPage(await readFile(path, "utf8")));
      }
    },
  ),
);
for (const path of htmlPages) {
  const route = path
    .slice(output.length + 1)
    .split(sep)
    .join("/");
  const page = pageByPath.get(path);
  assert.ok(page !== undefined, route + ": missing cached HTML page");
  if (route !== "404.html" && route !== "index.html") {
    const source = physicalEditSource(page, route);
    assert.ok(
      (await stat(source)).isFile(),
      route + ": edit link source is missing",
    );
    sourceLinks++;
  }
  for (const destination of page.destinations) {
    const url = new URL(destination, origin + "/rea/" + route);
    if (url.origin !== origin) continue;
    assert.ok(
      url.pathname.startsWith("/rea/"),
      route + ": local link escaped site base " + destination,
    );
    const key = url.pathname + url.hash;
    if (checked.has(key)) continue;
    checked.add(key);
    let target = decodeURIComponent(url.pathname.slice("/rea/".length));
    if (!target || target.endsWith("/")) target += "index.html";
    else if (!basename(target).includes(".")) target += ".html";
    const physical = resolve(output, target);
    assert.ok(
      physical.startsWith(output + sep),
      destination + ": published path escaped site output",
    );
    const targetPage = pageByPath.get(physical);
    if (targetPage === undefined) {
      let targetStat;
      try {
        targetStat = await stat(physical);
      } catch (cause) {
        if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR")
          throw new Error(route + ": broken rendered target " + destination, {
            cause,
          });
        throw new Error(
          route + ": cannot check rendered target " + destination,
          { cause },
        );
      }
      assert.ok(
        targetStat.isFile(),
        route + ": broken rendered target " + destination,
      );
    }
    if (url.hash && target.endsWith(".html")) {
      const fragment = decodeURIComponent(url.hash.slice(1));
      const ids =
        targetPage?.ids ?? renderedPage(await readFile(physical, "utf8")).ids;
      assert.ok(
        ids.has(fragment),
        route + ": missing rendered anchor " + destination,
      );
    }
    internalTargets++;
  }
}
function physicalEditSource(page, route) {
  const prefix = "https://github.com/morluto/rea/edit/main/docs/";
  const edit = page.destinations.find((destination) =>
    destination.startsWith(prefix),
  );
  assert.ok(edit, route + ": missing physical-source edit link");
  const source = resolve(
    documentation,
    decodeURIComponent(edit.slice(prefix.length)),
  );
  assert.ok(
    source.startsWith(documentation + sep),
    route + ": source escaped documentation root",
  );
  return source;
}
console.log(
  JSON.stringify({
    ok: true,
    published_routes: routes.length,
    html_pages: htmlPages.length,
    physical_edit_links: sourceLinks,
    distinct_internal_targets_and_anchors: internalTargets,
    scope:
      "actual generated HTML, local guide routes/edit sources/images and anchors; external network links are not fetched",
  }),
);
