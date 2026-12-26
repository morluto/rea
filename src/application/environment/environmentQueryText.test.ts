import { describe, expect, it } from "vitest";

import { MAX_SIZE_ROWS } from "../../../tests/fixtures/environmentStateLaterReads.js";
import { servedFrom } from "../../../tests/fixtures/environmentStateServing.js";
import { withQueryText } from "./environmentTools.js";

const served = servedFrom(MAX_SIZE_ROWS);
const tool = served.source.manifest.tools.find(
  (candidate) => candidate.name === "get_contacts",
)!;

describe("query values given as numbers or booleans", () => {
  it("spells a number or boolean query value as its JSON text and leaves others as given", () => {
    const args = {
      maxSize: 2,
      offset: false,
      body: { maxSize: 3 },
    };
    expect(withQueryText(tool, args)).toEqual({
      maxSize: "2",
      offset: "false",
      body: { maxSize: 3 },
    });
    expect(args).toMatchObject({ maxSize: 2, offset: false });
    const strings = { maxSize: "2", offset: ["0"] };
    expect(withQueryText(tool, strings)).toEqual(strings);
  });

  it("answers a list paged by a number as it answers the same page size given as text", () => {
    const numeric = served.answer("get_contacts", { maxSize: 2, offset: 0 });
    expect(numeric.body).toMatchObject({ list: [{ id: 1 }, { id: 2 }] });
    expect(numeric).toEqual(
      served.answer("get_contacts", { maxSize: "2", offset: "0" }),
    );
  });
});
