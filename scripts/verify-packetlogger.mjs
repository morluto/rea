#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { Ajv2020 } from "ajv/dist/2020.js";
import { toolContract } from "../dist/contracts/toolContracts.js";
import { parseEvidence } from "../dist/domain/evidence.js";
import { canonicalOutputSchema } from "./lib/canonical-output-schema.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import {
  requireMcpOutput,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";
import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  completeVerifierCommandCleanup,
  createVerifierRun,
} from "./lib/verifier-run.mjs";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: npm run verify:packetlogger -- [--pklg PATH]\nVerifies synthetic BE, LE, and multi-fragment L2CAP PacketLogger captures through CLI and MCP, plus an optional caller-supplied real .pklg capture.",
  );
  process.exit(0);
}
if (!(args.length === 0 || (args.length === 2 && args[0] === "--pklg")))
  throw new Error("Expected optional --pklg PATH");
const callerCapturePath = args[1] === undefined ? null : resolve(args[1]);

const encodeRecord = (seconds, microseconds, type, payload, byteOrder) => {
  const header = Buffer.alloc(13);
  const length = 9 + payload.length;
  if (byteOrder === "big-endian") {
    header.writeUInt32BE(length, 0);
    header.writeUInt32BE(seconds, 4);
    header.writeUInt32BE(microseconds, 8);
  } else {
    header.writeUInt32LE(length, 0);
    header.writeUInt32LE(seconds, 4);
    header.writeUInt32LE(microseconds, 8);
  }
  header[12] = type;
  return Buffer.concat([header, payload]);
};

const uuid128Le = (uuid) =>
  Buffer.from(uuid.replaceAll("-", ""), "hex").reverse();

const aclStart = (handle, cid, body, declaredLength = body.length) => {
  const l2cap = Buffer.alloc(4);
  l2cap.writeUInt16LE(declaredLength, 0);
  l2cap.writeUInt16LE(cid, 2);
  const aclBody = Buffer.concat([l2cap, body]);
  const acl = Buffer.alloc(4);
  acl.writeUInt16LE(handle & 0x0fff, 0);
  acl.writeUInt16LE(aclBody.length, 2);
  return Buffer.concat([acl, aclBody]);
};

const aclContinuation = (handle, fragment) => {
  const acl = Buffer.alloc(4);
  acl.writeUInt16LE((handle & 0x0fff) | (0x01 << 12), 0);
  acl.writeUInt16LE(fragment.length, 2);
  return Buffer.concat([acl, fragment]);
};

const splitL2cap = (handle, cid, body, maxAclBody) => {
  const firstMax = Math.max(1, maxAclBody - 4);
  const first = body.subarray(0, firstMax);
  const chunks = [aclStart(handle, cid, first, body.length)];
  for (let offset = first.length; offset < body.length; offset += maxAclBody) {
    chunks.push(
      aclContinuation(handle, body.subarray(offset, offset + maxAclBody)),
    );
  }
  return chunks;
};

const buildSyntheticCapture = (byteOrder, fragmented) => {
  const baseSec = 1_792_010_000;
  const connHandle = 0x0040;
  const txUuid = "abbaff01-e56a-484c-b832-8b17cf6cbfe8";
  const rxUuid = "abbaff02-e56a-484c-b832-8b17cf6cbfe8";
  const leConn = Buffer.alloc(21);
  leConn[0] = 0x3e;
  leConn[1] = 19;
  leConn[2] = 0x01;
  leConn[3] = 0x00;
  leConn.writeUInt16LE(connHandle, 4);
  leConn[7] = 0x01;
  Buffer.from("ffeeddccbbaa", "hex").copy(leConn, 8);
  const encV2 = Buffer.alloc(7);
  encV2[0] = 0x59;
  encV2[1] = 5;
  encV2[2] = 0x00;
  encV2.writeUInt16LE(connHandle, 3);
  encV2[5] = 0x01;
  encV2[6] = 16;
  const readByTypeReq = Buffer.alloc(7);
  readByTypeReq[0] = 0x08;
  readByTypeReq.writeUInt16LE(0x0040, 1);
  readByTypeReq.writeUInt16LE(0x0046, 3);
  readByTypeReq.writeUInt16LE(0x2803, 5);
  const makeCharEntry = (decl, props, val, uuid) => {
    const hdr = Buffer.alloc(5);
    hdr.writeUInt16LE(decl, 0);
    hdr[2] = props;
    hdr.writeUInt16LE(val, 3);
    return Buffer.concat([hdr, uuid128Le(uuid)]);
  };
  const readByTypeResp = Buffer.concat([
    Buffer.of(0x09, 21),
    makeCharEntry(0x0041, 0x04, 0x0042, txUuid),
    makeCharEntry(0x0043, 0x10, 0x0044, rxUuid),
  ]);
  const writeValue = Buffer.from(
    fragmented
      ? "450000200001000040110000a9fe0002a9fe000316341634000cdeadbeef"
      : "80",
    "hex",
  );
  const notifyValue = Buffer.from(
    fragmented
      ? "450000240002000040110000a9fe0003a9fe000216341634001016fefd0001aabbccdd"
      : "8100002020",
    "hex",
  );
  const attWrite = Buffer.concat([Buffer.of(0x52, 0x42, 0x00), writeValue]);
  const attNotify = Buffer.concat([Buffer.of(0x1b, 0x44, 0x00), notifyValue]);
  const records = [
    encodeRecord(baseSec, 1000, 0x01, leConn, byteOrder),
    encodeRecord(baseSec, 2000, 0x01, encV2, byteOrder),
    encodeRecord(
      baseSec,
      3000,
      0x02,
      aclStart(connHandle, 0x0004, readByTypeReq),
      byteOrder,
    ),
  ];
  let us = 4000;
  const respChunks = fragmented
    ? splitL2cap(connHandle, 0x0004, readByTypeResp, 20)
    : [aclStart(connHandle, 0x0004, readByTypeResp)];
  for (const chunk of respChunks) {
    records.push(encodeRecord(baseSec, us, 0x03, chunk, byteOrder));
    us += 1000;
  }
  const txChunks = fragmented
    ? splitL2cap(connHandle, 0x0004, attWrite, 18)
    : [aclStart(connHandle, 0x0004, attWrite)];
  const rxChunks = fragmented
    ? splitL2cap(connHandle, 0x0004, attNotify, 18)
    : [aclStart(connHandle, 0x0004, attNotify)];
  const pairs = Math.max(txChunks.length, rxChunks.length);
  for (let index = 0; index < pairs; index++) {
    if (txChunks[index] !== undefined) {
      records.push(encodeRecord(baseSec, us, 0x02, txChunks[index], byteOrder));
      us += 500;
    }
    if (rxChunks[index] !== undefined) {
      records.push(encodeRecord(baseSec, us, 0x03, rxChunks[index], byteOrder));
      us += 500;
    }
  }
  return {
    bytes: Buffer.concat(records),
    writeHex: writeValue.toString("hex"),
    notifyHex: notifyValue.toString("hex"),
  };
};

const run = createVerifierRun();
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const fixture = await VerifierFixture.open({
  prefix: "rea-packetlogger-verifier-",
  private: false,
});
const commands = await createVerifierCommands();
const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  REA_LOG_LEVEL: "silent",
  HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
  TMPDIR: fixture.path,
  TMP: fixture.path,
  TEMP: fixture.path,
};
const transport = await createOwnedMcpStdioTransport({
  command: process.execPath,
  arguments: [entrypoint, "mcp"],
  hostEnvironment: getDefaultEnvironment(),
  env: environment,
  expectedCommand: null,
  sweepTokenOwnedProcesses: true,
});
const client = completeEvidenceClient(
  new Client({ name: "packetlogger-verifier", version: "1" }),
);
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const contract = toolContract("inspect_packetlogger");
const measurements = [];
let primaryFailure;

const runCliJson = async (cliArgs) => {
  const completed = await commands.exec(
    process.execPath,
    [entrypoint, ...cliArgs, "--json"],
    { env: environment, timeout: 40_000, maxBuffer: 64 * 1024 * 1024 },
  );
  return parseEvidence(JSON.parse(completed.stdout));
};

try {
  await client.connect(transport);
  const listed = (await client.listTools()).tools.find(
    (entry) => entry.name === "inspect_packetlogger",
  );
  assert.ok(listed, "inspect_packetlogger must appear in MCP tools/list");
  for (const schema of [listed.inputSchema, canonicalOutputSchema(listed.name)])
    assert.ok(ajv.validateSchema(schema));
  const validateOutput = ajv.compile(canonicalOutputSchema(listed.name));

  const syntheticCases = [
    { name: "be-contiguous", byteOrder: "big-endian", fragmented: false },
    { name: "le-contiguous", byteOrder: "little-endian", fragmented: false },
    { name: "be-fragmented-l2cap", byteOrder: "big-endian", fragmented: true },
  ];

  for (const testCase of syntheticCases) {
    const built = buildSyntheticCapture(
      testCase.byteOrder,
      testCase.fragmented,
    );
    const capturePath = join(fixture.path, `${testCase.name}.pklg`);
    await writeFile(capturePath, built.bytes);
    const sha256 = createHash("sha256").update(built.bytes).digest("hex");

    const artifactCli = await runCliJson(["inspect-artifact", capturePath]);
    assert.equal(artifactCli.subject.identity.format, "packetlogger");

    const input = {
      path: capturePath,
      att_only: true,
      max_att_payload_bytes: 256,
    };
    assert.ok(ajv.validate(listed.inputSchema, input));
    const mcpRaw = await client.callTool({
      name: listed.name,
      arguments: input,
    });
    assert.ok(
      validateOutput(mcpRaw.structuredContent),
      JSON.stringify(validateOutput.errors),
    );
    const mcp = parseEvidence(
      requireMcpOutput(mcpRaw, contract.name, contract),
    );
    const cli = await runCliJson([
      "inspect-packetlogger",
      capturePath,
      "--att-only",
      "--max-att-payload-bytes",
      "256",
      "--detail",
      "complete",
    ]);
    assert.equal(cli.evidence_id, mcp.evidence_id);
    assert.deepEqual(cli.normalized_result, mcp.normalized_result);

    const cap = mcp.normalized_result;
    assert.equal(cap.artifact.sha256, sha256);
    assert.equal(cap.byte_order, testCase.byteOrder);
    assert.equal(cap.source_coverage.status, "complete-within-scope");
    assert.equal(cap.source_coverage.encryption, "not-decrypted");
    assert.equal(cap.source_coverage.live_capture, "not-performed");
    assert.equal(cap.summary.discovered_characteristics, 2);
    assert.equal(
      cap.summary.reassembled_l2cap_pdus,
      testCase.fragmented ? 3 : 0,
    );
    assert.equal(cap.connections[0]?.encryption_enabled, true);
    const extractedHex = cap.records
      .filter((record) => typeof record.att_value_hex === "string")
      .map((record) => record.att_value_hex);
    assert.ok(extractedHex.includes(built.writeHex));
    assert.ok(extractedHex.includes(built.notifyHex));

    const summaryRaw = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: mcp.evidence_id },
        view: { kind: "summary" },
      },
    });
    const summaryView = parseEvidence(
      requireMcpOutput(
        summaryRaw,
        "inspect_analysis_view",
        toolContract("inspect_analysis_view"),
      ),
    ).normalized_result;
    assert.equal(summaryView.kind, "summary");
    assert.equal(summaryView.parent_evidence_id, mcp.evidence_id);
    assert.equal(summaryView.parent_operation, "inspect_packetlogger");
    assert.equal(summaryView.summary.byte_order, testCase.byteOrder);
    assert.equal(
      summaryView.summary.summary.reassembled_l2cap_pdus,
      testCase.fragmented ? 3 : 0,
    );

    const unsupportedView = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: mcp.evidence_id },
        view: { kind: "api-surface" },
      },
    });
    assert.equal(
      requireMcpToolError(unsupportedView).code,
      "unsupported_target",
    );

    measurements.push({
      lane: testCase.name,
      sha256,
      byte_order: cap.byte_order,
      records: cap.summary.records,
      att_packets: cap.summary.att_packets,
      reassembled_l2cap_pdus: cap.summary.reassembled_l2cap_pdus,
      cli_mcp_parity: true,
      retained_summary: true,
    });
  }

  if (callerCapturePath === null) {
    measurements.push({
      lane: "caller-capture",
      status: "unverified",
      reason: "no --pklg PATH supplied",
    });
  } else {
    const rawBytes = await readFile(callerCapturePath);
    const sha256 = createHash("sha256").update(rawBytes).digest("hex");
    const mcpRaw = await client.callTool({
      name: listed.name,
      arguments: { path: callerCapturePath, max_records: 50 },
    });
    const mcp = parseEvidence(
      requireMcpOutput(mcpRaw, contract.name, contract),
    );
    const cli = await runCliJson([
      "inspect-packetlogger",
      callerCapturePath,
      "--max-records",
      "50",
      "--detail",
      "complete",
    ]);
    assert.equal(cli.evidence_id, mcp.evidence_id);
    assert.deepEqual(cli.normalized_result, mcp.normalized_result);
    assert.equal(mcp.normalized_result.artifact.sha256, sha256);
    measurements.push({
      lane: "caller-capture",
      status: "verified",
      path: callerCapturePath,
      sha256,
      byte_order: mcp.normalized_result.byte_order,
      records: mcp.normalized_result.summary.records,
      reassembled_l2cap_pdus:
        mcp.normalized_result.summary.reassembled_l2cap_pdus,
      coverage: mcp.normalized_result.source_coverage.status,
      cli_mcp_parity: true,
    });
  }
} catch (cause) {
  primaryFailure = cause;
} finally {
  await client.close().catch(() => {});
  await transport.close().catch(() => {});
}

const completed = await completeVerifierCommandCleanup(
  {
    run,
    workspaceFixture: fixture,
    closeCommands: () => commands.close(),
    primaryFailure,
    label: "PacketLogger",
  },
  async (verifiedRun) => verifiedRun,
);
if (primaryFailure !== undefined) throw primaryFailure;
await fixture.release();
console.log(
  JSON.stringify(
    {
      verifier: "packetlogger",
      run_id: completed.run_id,
      process_lineage: completed.process_lineage.status,
      measurements,
    },
    null,
    2,
  ),
);
