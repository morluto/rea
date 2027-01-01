import { expect, it } from "vitest";

import { completeSteps } from "../../../tests/support/completeSteps.js";
import {
  htmlArtifactReferences,
  htmlArtifactReferenceSteps,
} from "./htmlArtifactReferences.js";

it.each(["&#46;", "\r\n", "😀", "</script>", "<template>"])(
  "preserves HTML script facts when a parser chunk splits %j",
  (marker) => {
    const body =
      '<base href="./assets/"><script>line\r\n😀</script><template>' +
      '<script src="ignore.js"></script></template>' +
      '<script src="actual&#46;js"></script>';
    const markerStart = body.indexOf(marker);
    expect(markerStart).toBeGreaterThan(0);
    const opening = "<!doctype html><!--";
    const padding = 16 * 1024 - opening.length - 3 - markerStart - 1;
    const text = opening + " ".repeat(padding) + "-->" + body;
    const expected = htmlArtifactReferences(text);
    expect(expected.scripts.map(({ scriptPath }) => scriptPath)).toEqual([
      "actual.js",
    ]);
    expect(expected.inlineScriptCount).toBe(1);
    expect(completeSteps(htmlArtifactReferenceSteps(text))).toEqual(expected);
  },
);

it.each([
  ['<script data-src="decoy.js"></script>', []],
  ['<script x:src="decoy.js"></script>', []],
  [`<script title='src="decoy.js"'></script>`, []],
  [
    `<SCRIPT title=">" data-src="decoy.js" SRC='actual.js'></SCRIPT>`,
    ["actual.js"],
  ],
  ['<script src="actual.js" src="decoy.js"></script>', ["actual.js"]],
  ['<script src="" src="decoy.js"></script>', []],
  ['<script src="actual&#46;js"></script>', ["actual.js"]],
  ['<!-- <script src="decoy.js"></script> -->', []],
  ['<textarea><script src="decoy.js"></script></textarea>', []],
  ['<style><script src="decoy.js"></script></style>', []],
  [`<script>const text = '<script src="decoy.js">';</script>`, []],
  [
    '<template><base href="decoy/"><script src="decoy.js"></script></template>',
    [],
  ],
  ['<svg><script src="decoy.js"></script></svg>', []],
  [
    '<svg><foreignObject><script src="actual.js"></script></foreignObject></svg>',
    ["actual.js"],
  ],
])("extracts document references from %s", (text, expected) => {
  expect(
    htmlArtifactReferences(text).scripts.map(({ scriptPath }) => scriptPath),
  ).toEqual(expected);
});

it("retains exact opening-tag coordinates rather than the script body", () => {
  const opening = '<script\n title=">" src=actual.js>';
  const prefix = "<!doctype html>\n\n";
  const text = `${prefix}${opening}ignored body</script>`;
  expect(htmlArtifactReferences(text)).toEqual({
    inlineScripts: [],
    inlineScriptCount: 0,
    scripts: [
      {
        scriptPath: "actual.js",
        scriptType: "classic",
        baseHref: null,
        location: {
          start: { line: 3, column: 0 },
          end: { line: 4, column: ' title=">" src=actual.js>'.length },
        },
      },
    ],
  });
});

it.each([
  [
    '<script src="before.js"></script><base href="./assets/"><script src="after.js"></script>',
    [
      ["before.js", null],
      ["after.js", "./assets/"],
    ],
  ],
  [
    '<base href="assets/"><script src="one.js"></script><script src="two.js"></script>',
    [
      ["one.js", "assets/"],
      ["two.js", "assets/"],
    ],
  ],
  [
    '<script src="one.js"></script><script src="two.js"></script><base href="assets/">',
    [
      ["one.js", null],
      ["two.js", null],
    ],
  ],
  [
    '<base href="first/"><script src="one.js"></script><base href="second/"><script src="two.js"></script>',
    [
      ["one.js", "first/"],
      ["two.js", "first/"],
    ],
  ],
  [
    '<script src="one.js"></script><base href="first/"><base href="second/"><script src="two.js"></script>',
    [
      ["one.js", null],
      ["two.js", "first/"],
    ],
  ],
])(
  "applies a base href only to scripts after it in source order",
  (text, expected) => {
    expect(
      htmlArtifactReferences(text).scripts.map(({ scriptPath, baseHref }) => [
        scriptPath,
        baseHref,
      ]),
    ).toEqual(expected);
  },
);

it("uses the first base in the tree when the parser prepares each script", () => {
  const html =
    '<table><tr><td><base href="a/"><script src="one.js"></script></td></tr>' +
    '<base href="b/"></table><script src="two.js"></script>';
  expect(
    htmlArtifactReferences(html).scripts.map(({ scriptPath, baseHref }) => [
      scriptPath,
      baseHref,
    ]),
  ).toEqual([
    ["one.js", "a/"],
    ["two.js", "b/"],
  ]);
});

it.each([
  ['<base data-href="decoy/"><base href=actual/>', "actual/"],
  ['<base href="actual&#47;" href="decoy/"><base href="later/">', "actual/"],
  ['<base href=""><base href="decoy/">', ""],
  ['<template><base href="decoy/"></template><base href="actual/">', "actual/"],
  ['<!-- <base href="decoy/"> --><base title=">" href="actual/">', "actual/"],
])("selects the first real base href from %s", (text, expected) => {
  expect(
    htmlArtifactReferences(`${text}<script src="after.js"></script>`).scripts[0]
      ?.baseHref,
  ).toBe(expected);
});

it.each([
  [
    "https://fixture:placeholder@cdn.example.test:443/app.js?v=1#main",
    "https://cdn.example.test:443/app.js?v=1#main",
  ],
  [
    "http://fixture@cdn.example.test:80/app.js",
    "http://cdn.example.test:80/app.js",
  ],
  [
    " //fixture:placeholder@cdn.example.test/app.js",
    " //cdn.example.test/app.js",
  ],
  [
    "//fixture:placeholder@cdn.&#9;example.test/app.js",
    "//cdn.example.test/app.js",
  ],
  [
    "https://fixture:placeholder@cdn.&#9;example.test:443/a/../app.js?v=1#main",
    "https://cdn.example.test:443/a/../app.js?v=1#main",
  ],
  ["assets/app@2x.js", "assets/app@2x.js"],
  ["assets/app&#9;@2x.js", "assets/app\t@2x.js"],
])("removes only URL userinfo from script and base URL %s", (url, expected) => {
  const [script] = htmlArtifactReferences(
    `<base href="${url.replace("app.js", "")}"><script src="${url}"></script>`,
  ).scripts;
  expect(script?.scriptPath).toBe(expected);
  expect(script?.baseHref).toBe(expected.replace("app.js", ""));
  const page = "https://page.example.test/index.html";
  const declared = new URL(url.replaceAll("&#9;", "\t"), page);
  declared.username = "";
  declared.password = "";
  expect(new URL(expected, page).href).toBe(declared.href);
});

it("ignores a base href that follows every script", () => {
  const text =
    '<script src="one.js"></script><script src="two.js"></script><base href="assets/">';
  expect(
    htmlArtifactReferences(text).scripts.map(({ baseHref }) => baseHref),
  ).toEqual([null, null]);
});

const shadowScripts =
  '<script src="shadow.js"></script><script>run();</script>';

it.each([
  ["div", "open"],
  ["p", "CLOSED"],
  ["my-card", "open"],
])(
  "reports scripts a browser runs in the shadow root of %s with mode %s",
  (host, mode) => {
    const result = htmlArtifactReferences(
      `<${host}><template shadowrootmode="${mode}">${shadowScripts}</template></${host}>`,
    );
    expect(result.scripts.map(({ scriptPath }) => scriptPath)).toEqual([
      "shadow.js",
    ]);
    expect(result.inlineScriptCount).toBe(1);
  },
);

it.each([
  `<div><template shadowrootmode="">${shadowScripts}</template></div>`,
  `<div><template shadowrootmode=" open ">${shadowScripts}</template></div>`,
  `<a><template shadowrootmode="open">${shadowScripts}</template></a>`,
  `<font-face><template shadowrootmode="open">${shadowScripts}</template></font-face>`,
  `<svg><foreignObject><template shadowrootmode="open">${shadowScripts}</template></foreignObject></svg>`,
  `<div><template shadowrootmode="open"></template><template shadowrootmode="open">${shadowScripts}</template></div>`,
  `<template><div><template shadowrootmode="open">${shadowScripts}</template></div></template>`,
  `<div><template shadowrootmode="open"><template>${shadowScripts}</template></template></div>`,
])("keeps scripts inert when no shadow root is attached in %s", (text) => {
  expect(htmlArtifactReferences(text)).toEqual({
    scripts: [],
    inlineScripts: [],
    inlineScriptCount: 0,
  });
});

it.each([
  [
    `<a href="x"><div><template shadowrootmode="open">${shadowScripts}</template>Card <a href="y">inner</a></div></a>`,
    ["shadow.js"],
  ],
  [
    `<b><section><template shadowrootmode="open">${shadowScripts}</template>text</b></section>`,
    ["shadow.js"],
  ],
  [
    `<b><p><template shadowrootmode="open"></template></b><template shadowrootmode="open">${shadowScripts}</template></p>`,
    [],
  ],
])(
  "attaches shadow roots before misnested formatting moves the template in %s",
  (text, expected) => {
    const result = htmlArtifactReferences(text);
    expect(result.scripts.map(({ scriptPath }) => scriptPath)).toEqual(
      expected,
    );
    expect(result.inlineScriptCount).toBe(expected.length);
    expect(completeSteps(htmlArtifactReferenceSteps(text))).toEqual(result);
  },
);

it("keeps source order, coordinates and the document base across nested shadow roots", () => {
  const nested =
    '<p><template shadowrootmode="open"><script src="inner.js"></script></template></p>';
  const text =
    '<base href="assets/"><div><template shadowrootmode="open">' +
    `<base href="decoy/">\n${nested}<script>run();</script></template>` +
    '<script src="light.js"></script></div>';
  const result = htmlArtifactReferences(text);
  expect(
    result.scripts.map(({ scriptPath, baseHref }) => [scriptPath, baseHref]),
  ).toEqual([
    ["inner.js", "assets/"],
    ["light.js", "assets/"],
  ]);
  const column = nested.length + "<script>".length;
  expect(result.inlineScripts).toEqual([
    {
      scriptType: "classic",
      text: "run();",
      location: {
        start: { line: 2, column },
        end: { line: 2, column: column + "run();".length },
      },
    },
  ]);
  expect(
    htmlArtifactReferences(
      '<div><template shadowrootmode="open"><base href="decoy/"></template></div><script src="after.js"></script>',
    ).scripts,
  ).toMatchObject([{ scriptPath: "after.js", baseHref: null }]);
});

it("traverses deep valid document content without recursive stack growth", () => {
  const depth = 12_000;
  const text = `${"<div>".repeat(depth)}<script src=actual.js></script>${"</div>".repeat(depth)}`;
  expect(
    htmlArtifactReferences(text).scripts.map(({ scriptPath }) => scriptPath),
  ).toEqual(["actual.js"]);
});

it.each([
  ["<script>run();</script>", ["classic"]],
  ['<script type="">run();</script>', ["classic"]],
  ['<script type=" Text/JavaScript ">run();</script>', ["classic"]],
  ['<script type="application/x-javascript">run();</script>', ["classic"]],
  ['<script language="javascript">run();</script>', ["classic"]],
  ['<script language="">run();</script>', ["classic"]],
  ['<script type="MODULE">import "./x.js";</script>', ["module"]],
  ['<script type=" module ">import "./x.js";</script>', []],
  ['<script language=" javascript ">run();</script>', []],
  ["<script nomodule>run();</script>", ["classic"]],
  ['<script src="actual.js">run();</script>', []],
  ['<script src="">run();</script>', []],
  ["<script>  \n\t </script>", []],
  ['<script type="application/json">{"a":1}</script>', []],
  ['<script type="application/ld+json">{}</script>', []],
  ['<script type="importmap">{"imports":{}}</script>', []],
  ['<script type="speculationrules">{}</script>', []],
  ['<script type="text/template"><p>x</p></script>', []],
  ['<script language="vbscript">run()</script>', []],
  ["<!-- <script>run();</script> -->", []],
  ["<template><script>run();</script></template>", []],
  ["<svg><script>run();</script></svg>", ["classic"]],
])("classifies inline JavaScript in %s", (text, expected) => {
  expect(
    htmlArtifactReferences(text).inlineScripts.map(
      ({ scriptType }) => scriptType,
    ),
  ).toEqual(expected);
});

it.each([
  ['src="ignored.js"', null, "classic"],
  ['other:href="ignored.js"', null, "classic"],
  ['language="vbscript"', null, "classic"],
  ['xlink:type="simple"', null, "classic"],
  ['type=" Text/JavaScript "', null, "classic"],
  ['type="MODULE"', null, "module"],
  ['type=" module "', null, null],
  ['type="application/json"', null, null],
  ['type="text/javascript; charset=utf-8"', null, null],
  ['href="external.js"', "external.js", null],
  ['xlink:href="external.js"', "external.js", null],
  ['href="first.js" xlink:href="second.js"', "first.js", null],
  ['xlink:href="second.js" href="first.js"', "first.js", null],
  ['href="" xlink:href="ignored.js"', null, null],
] as const)(
  "retains the effective SVG script source or inline body with %s",
  (attributes, source, type) => {
    const result = htmlArtifactReferences(
      `<svg><script ${attributes}>run();</script></svg>`,
    );
    expect(result.scripts.map(({ scriptPath }) => scriptPath)).toEqual(
      source === null ? [] : [source],
    );
    expect(result.inlineScripts.map(({ scriptType }) => scriptType)).toEqual(
      type === null ? [] : [type],
    );
    expect(result.inlineScriptCount).toBe(type === null ? 0 : 1);
  },
);

it("retains exact SVG body coordinates and skips SVG inside templates", () => {
  const prefix = '<!doctype html>\n<svg><script src="ignored.js">';
  const body = "\nrun();\n";
  const result = htmlArtifactReferences(
    `${prefix}${body}</script></svg><template><svg><script>x</script></svg></template>`,
  );
  expect(result.inlineScriptCount).toBe(1);
  expect(result.inlineScripts).toEqual([
    {
      scriptType: "classic",
      text: body,
      location: { start: { line: 2, column: 30 }, end: { line: 4, column: 0 } },
    },
  ]);
});

it("retains exact inline script body coordinates, including unclosed scripts", () => {
  const prefix = "<!doctype html>\n<script>";
  const body = "\nfetch('/api');\n";
  for (const ending of ["</script><p>after</p>", ""])
    expect(
      htmlArtifactReferences(`${prefix}${body}${ending}`).inlineScripts,
    ).toEqual([
      {
        scriptType: "classic",
        location: {
          start: { line: 2, column: 8 },
          end: { line: 4, column: 0 },
        },
        text: body,
      },
    ]);
});

it.each([
  ['type=" Text/JavaScript "', "classic"],
  ['type="MODULE"', "module"],
  ['type="application/json"', null],
  ['type="importmap"', null],
  ['type="speculationrules"', null],
  ['language="vbscript"', null],
  ['type=" module "', null],
])(
  "retains external src with parsed JavaScript type for %s",
  (attributes, scriptType) => {
    expect(
      htmlArtifactReferences(`<script ${attributes} src="source.js"></script>`)
        .scripts,
    ).toMatchObject([{ scriptPath: "source.js", scriptType }]);
  },
);
