import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { jadxBridgeIdentity } from "../../../dist/android/JadxRelease.js";
import { completeEvidenceClient } from "../../lib/complete-evidence.mjs";
import { createOwnedMcpStdioTransport } from "../../lib/owned-mcp-stdio.mjs";
import { withVerifierCleanup } from "../../lib/verifier-cleanup.mjs";
import { registerVerifierMcpCleanup } from "../../lib/verifier-mcp-owner.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../lib/verifier-fixture.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";

const STDERR_TAIL_BYTES = 64 * 1024;
const EOF_EXIT_MS = 60_000;

const expectedInputs = {
  list_classes: {
    properties: { offset: "integer", limit: "integer", query: "string" },
    required: [],
  },
  get_class_summary: {
    properties: {
      class_name: "string",
      method_name: "string",
      reference_target: "boolean",
      dex_static_values: "boolean",
    },
    required: ["class_name"],
  },
  get_method_body: {
    properties: {
      class_name: "string",
      method_name: "string",
      overload_index: "integer",
    },
    required: ["class_name", "method_name"],
  },
  get_xrefs_to_class: {
    properties: { class_name: "string" },
    required: ["class_name"],
  },
  get_xrefs_to_method: {
    properties: {
      class_name: "string",
      method_name: "string",
      overload_index: "integer",
      reference_target: "boolean",
    },
    required: ["class_name", "method_name"],
  },
  rea_jvm_status: { properties: {}, required: [] },
  rea_native_declarations: {
    properties: { path: "string" },
    required: ["path"],
  },
  get_app_info: { properties: {}, required: [] },
  get_android_manifest: { properties: {}, required: [] },
};

export const verifyAndroidBridgeCatalog = async ({
  java,
  jar,
  bridge,
  repository,
  jvmArguments = [],
}) => {
  const bridgeIdentity = jadxBridgeIdentity();
  if (!bridgeIdentity.ok) throw new Error(bridgeIdentity.error);
  const fixture = await VerifierFixture.open({
    prefix: "rea-android-bridge-",
    private: false,
  });
  await withVerifierFixture(fixture, async () => {
    const transport = await createOwnedMcpStdioTransport({
      command: java,
      arguments: [...jvmArguments, "-classpath", jar, bridge],
      cwd: repository,
      hostEnvironment: getDefaultEnvironment(),
      expectedCommand: null,
      sweepTokenOwnedProcesses: true,
    });
    const client = completeEvidenceClient(
      new Client({ name: "rea-bridge-catalog", version: "1" }),
    );
    const cleanup = registerVerifierMcpCleanup(fixture, client, transport);
    await withVerifierCleanup(async () => {
      try {
        await client.connect(transport);
        assert.deepEqual(
          client.getServerVersion(),
          {
            name: bridgeIdentity.value.name,
            version: bridgeIdentity.value.version,
          },
          "The bridge must report the identity REA expects",
        );
        const tools = new Map(
          (await client.listTools()).tools.map((tool) => [tool.name, tool]),
        );
        assert.deepEqual(
          [...tools.keys()].sort(),
          [...Object.keys(expectedInputs), "load_apk"].sort(),
          "The bridge must advertise only the tools REA consumes",
        );
        assert.ok(
          tools.get("load_apk").inputSchema.properties?.path,
          "load_apk must keep advertising the caller's target path",
        );
        for (const [name, expected] of Object.entries(expectedInputs)) {
          const { inputSchema } = tools.get(name);
          const properties = inputSchema.properties ?? {};
          assert.deepEqual(
            Object.keys(properties).sort(),
            Object.keys(expected.properties).sort(),
            `${name} input properties`,
          );
          for (const [field, type] of Object.entries(expected.properties))
            assert.equal(
              properties[field]?.type,
              type,
              `${name}.${field} must stay ${type}`,
            );
          assert.deepEqual(
            [...(inputSchema.required ?? [])].sort(),
            [...expected.required].sort(),
            `${name} required fields`,
          );
        }
        console.log("PASS real bridge tool catalog and input schemas");
      } catch (cause) {
        const tail = (transport.diagnostics()?.stderr ?? "")
          .slice(-STDERR_TAIL_BYTES)
          .trim();
        if (tail === "") throw cause;
        throw new Error(
          `${cause instanceof Error ? cause.message : String(cause)}\n--- bridge stderr (last ${STDERR_TAIL_BYTES} bytes) ---\n${tail}`,
          { cause },
        );
      }
    }, cleanup);
  });
};

export const verifyAndroidBridgeEarlyEof = async ({
  java,
  jar,
  bridge,
  repository,
  jvmArguments = [],
}) => {
  const commands = await createVerifierCommands();
  try {
    await commands.exec(java, [...jvmArguments, "-classpath", jar, bridge], {
      cwd: repository,
      stdin: "closed-pipe",
      timeout: EOF_EXIT_MS,
    });
    console.log("PASS real bridge exits on early client disconnect");
  } catch (cause) {
    throw new Error(
      "The bridge must exit when its client disconnects before initialize",
      { cause },
    );
  } finally {
    await commands.close();
  }
};
