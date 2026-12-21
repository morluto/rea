import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
design/limits-and-recovery linux-auditd-logs
`
  .trim()
  .split(/\s+/u);
assert.equal(routes.length, 67);
assert.equal(new Set(routes).size, routes.length);

const namedReferences = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
function decodeReferences(value) {
  return value.replace(
    /&(#(?:x[0-9a-fA-F]+|\d+)|amp|apos|gt|lt|quot);/gu,
    (reference, body) => {
      if (!body.startsWith("#")) return namedReferences[body];
      const codePoint =
        body[1] === "x"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : reference;
    },
  );
}
function renderedAttributes(html) {
  const rendered = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(
      /<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/giu,
      "",
    );
  const elements = [];
  for (const tag of rendered.matchAll(
    /<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu,
  )) {
    const attributes = new Map();
    for (const attribute of tag[2].matchAll(
      /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu,
    )) {
      const name = attribute[1].toLowerCase();
      if (!attributes.has(name))
        attributes.set(
          name,
          decodeReferences(attribute[2] ?? attribute[3] ?? attribute[4] ?? ""),
        );
    }
    elements.push({ name: tag[1].toLowerCase(), attributes });
  }
  return elements;
}
function renderedDestinations(html) {
  const destinations = [];
  for (const element of renderedAttributes(html)) {
    const destination =
      element.name === "a"
        ? element.attributes.get("href")
        : element.name === "img"
          ? element.attributes.get("src")
          : undefined;
    if (destination) destinations.push(destination);
  }
  return destinations;
}
function renderedIds(html) {
  const ids = new Set();
  for (const element of renderedAttributes(html)) {
    const id = element.attributes.get("id");
    if (id) ids.add(id);
  }
  return ids;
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
for (const route of routes) {
  const html = await readFile(resolve(output, route + ".html"), "utf8");
  const edit = physicalEditSource(html, route);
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
/** @type {Map<string, string>} */
const htmlByPath = new Map();
let nextPageIndex = 0;
await Promise.all(
  Array.from(
    { length: Math.min(READ_CONCURRENCY, htmlPages.length) },
    async () => {
      while (nextPageIndex < htmlPages.length) {
        const page = htmlPages[nextPageIndex++];
        htmlByPath.set(page, await readFile(page, "utf8"));
      }
    },
  ),
);
for (const page of htmlPages) {
  const route = page
    .slice(output.length + 1)
    .split(sep)
    .join("/");
  const html = htmlByPath.get(page);
  assert.ok(html !== undefined, route + ": missing cached HTML page");
  if (route !== "404.html" && route !== "index.html") {
    const source = physicalEditSource(html, route);
    assert.ok(
      (await stat(source)).isFile(),
      route + ": edit link source is missing",
    );
    sourceLinks++;
  }
  for (const destination of renderedDestinations(html)) {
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
    const cachedTargetHtml = htmlByPath.get(physical);
    if (cachedTargetHtml === undefined) {
      const targetStat = await stat(physical).catch(() => undefined);
      assert.ok(
        targetStat?.isFile(),
        route + ": broken rendered target " + destination,
      );
    }
    if (url.hash && target.endsWith(".html")) {
      const fragment = decodeURIComponent(url.hash.slice(1));
      const targetHtml = cachedTargetHtml ?? (await readFile(physical, "utf8"));
      assert.ok(
        renderedIds(targetHtml).has(fragment),
        route + ": missing rendered anchor " + destination,
      );
    }
    internalTargets++;
  }
}
function physicalEditSource(html, route) {
  const prefix = "https://github.com/morluto/rea/edit/main/docs/";
  const edit = renderedDestinations(html).find((destination) =>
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
