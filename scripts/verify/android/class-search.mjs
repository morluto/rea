import assert from "node:assert/strict";
import { parseEvidence } from "../../../dist/domain/evidence.js";
import { requireMcpOutput } from "../../lib/mcp-verifier-results.mjs";

/** Compare native selection with an explicit full-inventory oracle on one live session. */
export const verifyAndroidClassSearch = async ({ client, path, sha256 }) => {
  const search = async (query, paging = {}) => {
    const input = { path, query, ...paging };
    const response = await client.callTool(
      { name: "search_android_classes", arguments: input },
      { timeout: 150_000 },
    );
    assert.notEqual(response.structuredContent, undefined);
    const evidence = parseEvidence(
      requireMcpOutput(response, "search_android_classes"),
    );
    const result = evidence.normalized_result;
    assert.equal(evidence.subject.identity.sha256, sha256);
    assert.deepEqual(evidence.parameters, input);
    assert.equal(result.query, query);
    return result;
  };
  // The default page is a sample. Ask for all rows of the pinned fixture
  // before comparing native filters with the complete class inventory.
  const first = await search("");
  const full =
    first.next_offset === null
      ? first
      : await search("", { limit: first.total_classes });
  assert.equal(full.coverage, "complete");
  assert.equal(full.next_offset, null);
  assert.equal(full.matches.length, first.total_classes);
  for (const query of [
    "ApiDemos",
    "apidemos",
    "[.*]",
    "😀",
    "日本語",
    "\0",
    "\ud800",
    "\udc00",
  ]) {
    const selected = await search(query);
    assert.equal(selected.coverage, "complete");
    assert.equal(selected.total_classes, full.total_classes);
    assert.deepEqual(
      selected.matches,
      full.matches.filter((name) => name.includes(query)),
    );
  }
  console.log(
    "PASS native class search matches full inventory, including literal and UTF-16 selectors",
  );
};
