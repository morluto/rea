import { afterEach, expect, it } from "vitest";
import { EnhancedTools } from "../../../../src/application/EnhancedTools.js";
import {
  callGraphSession,
  removeCallGraphSessions,
} from "../../../fixtures/idaCallGraph.js";

afterEach(removeCallGraphSessions);

it("lists and counts each IDA xref source address once when it holds both code and data references", async () => {
  const { client, producer } = await callGraphSession({ callees: [] });
  const fixtureCall = producer.overrideCall;
  producer.overrideCall = (name, args) =>
    name === "xrefs_to"
      ? [
          {
            xrefs: [
              { addr: "0x2000", type: "code", fn: null },
              { addr: "0x2000", type: "data", fn: null },
              { addr: "0x3000", type: "code", fn: null },
            ],
            more: false,
          },
        ]
      : fixtureCall?.(name, args);
  try {
    const direct = await client.execute("xrefs", { address: "0x1000" });
    if (!direct.ok) throw direct.error;
    expect(direct.value.result).toEqual(["0x2000", "0x3000"]);

    const paged = await new EnhancedTools(client).executeValidated({
      name: "find_xrefs_to_name",
      input: { name: "main", limit: 10 },
    });
    if (!paged.ok) throw paged.error;
    expect(paged.value).toMatchObject({
      xrefs: ["0x2000", "0x3000"],
      observed_xrefs: 2,
      total_xrefs: 2,
    });
  } finally {
    await client.close();
  }
});
