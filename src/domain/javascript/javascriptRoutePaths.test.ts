import { expect, it } from "vitest";

import { nextScriptBasePath } from "./javascriptRoutePaths.js";

it.each([
  ["//cdn.example.test/_next/static/chunks/app/reports/page.js", ""],
  ["//cdn.example.test/docs/_next/static/chunks/app/reports/page.js", "/docs"],
])(
  "reads the pathname of a scheme-relative Next script URL: %s",
  (url, expected) => {
    expect(nextScriptBasePath(url)).toBe(expected);
  },
);
