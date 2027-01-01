import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";

import * as artifact from "../../scripts/lib/artifact-e2e.mjs";

const [mode, target] = process.argv.slice(2);
assert.ok(
  ["corrupt", "cancel-finalization", "failure-cancel-finalization"].includes(
    mode,
  ),
);
assert.equal(typeof target, "string");

const controller = new AbortController();
if (mode === "cancel-finalization" || mode === "failure-cancel-finalization") {
  const close = Client.prototype.close;
  Client.prototype.close = async function () {
    const settled = close.call(this);
    controller.abort(new Error("cancelled during final cleanup"));
    return settled;
  };
}

const request = Client.prototype.request;
let corruptedReplies = 0;
Client.prototype.request = async function (input, options) {
  const result = await request.call(this, input, options);
  if (
    mode !== "corrupt" ||
    input.method !== "tools/call" ||
    input.params.name !== "open_bundle_resources"
  )
    return result;
  assert.equal(
    typeof result.structuredContent?.result?.canonical_path,
    "string",
    "The real reply omitted the field selected for fault injection",
  );
  corruptedReplies++;
  return {
    ...result,
    structuredContent: {
      ...result.structuredContent,
      result: { ...result.structuredContent.result, canonical_path: 777 },
    },
  };
};

let error;
try {
  await artifact.withBundleResourcesMcp(
    target,
    async () => {
      if (mode === "failure-cancel-finalization")
        throw new Error("work failed before cancellation");
    },
    { signal: controller.signal },
  );
} catch (cause) {
  error = {
    name: cause instanceof Error ? cause.name : "unknown",
    message: cause instanceof Error ? cause.message : String(cause),
    code: cause?.code ?? null,
  };
}
process.stdout.write(
  JSON.stringify({
    accepted: error === undefined,
    corruptedReplies,
    error: error ?? null,
  }) + "\n",
);
