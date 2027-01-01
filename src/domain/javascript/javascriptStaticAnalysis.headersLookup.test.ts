import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

it("keeps a Headers lookup out of endpoints after reading its cookies", () => {
  const analysis = analyzeJavaScriptStaticSource(`
    const headers = new Headers({ "set-cookie": "session=1" });
    const cookies = headers.getSetCookie();
    console.log(cookies, headers.get("/accounts"));
  `);
  expect(analysis.endpoints).toEqual([]);
});
