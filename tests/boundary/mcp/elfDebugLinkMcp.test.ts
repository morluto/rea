import { crc32 } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  DEFAULT_ELF_DEBUG_CANDIDATE_BYTES,
  DEFAULT_INSPECT_ELF_DEBUG_LINK_ENTRIES,
} from "../../../src/domain/native/elfDebugLink.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  debuglinkSection,
  elfDebugCandidateFixture,
  elfDebugLinkFixture,
  FIXTURE_BUILD_ID_HEX,
  FIXTURE_DEBUG_NAME,
} from "../../../src/native/elf/ElfDebugLink.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../../support/mcp/fileInspection.js";

// distinct-adapter: CLI covers relative caller paths and candidate matching. MCP covers advertised hints, provenance, and retained Evidence on budget refusal.
const debugLinkContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_elf_debug_link",
);

fileInspectionTest(
  "advertises inspect_elf_debug_link and reads an ELF32 big-endian image",
  async ({ client }) => {
    await expectInspectionHints(client, "inspect_elf_debug_link");
    const root = await createTestTempDirectory("rea-elf-debug-link-mcp-");
    const path = join(root, "prog");
    await writeFile(
      path,
      elfDebugLinkFixture({ bits: 32, little: false, machine: 20 }),
    );
    const response = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = debugLinkContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result).toMatchObject({
      format: "elf32",
      byte_order: "big",
      machine: 20,
      debuglink: {
        status: "present",
        crc32_hex: "12345678",
        filename: {
          text: FIXTURE_DEBUG_NAME,
          trust: "observed-untrusted",
        },
      },
      build_id: { hex: FIXTURE_BUILD_ID_HEX },
    });
    const identity = evidence.subject.identity;
    expect(identity.kind).toBe("file");
    if (identity.kind === "file") expect(identity.architecture).toBe("powerpc");
    expect(evidence.normalized_result.verification).toBeNull();
    expect(evidence.parameters).toEqual({ path });
    const explicit = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: {
        path,
        max_entries: DEFAULT_INSPECT_ELF_DEBUG_LINK_ENTRIES,
      },
    });
    expect(explicit.isError).not.toBe(true);
    const selected = debugLinkContract.outputSchema.parse(
      explicit.structuredContent,
    );
    expect(selected.parameters).toEqual({
      path,
      max_entries: DEFAULT_INSPECT_ELF_DEBUG_LINK_ENTRIES,
    });
    expect(selected.normalized_result).toEqual(evidence.normalized_result);
    expect(selected.evidence_id).not.toBe(evidence.evidence_id);
  },
);

fileInspectionTest(
  "keeps the debuglink filename and lookup candidates with nonzero padding",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-debug-link-mcp-pad-");
    const path = join(root, "prog");
    const encoded = Buffer.from(`${FIXTURE_DEBUG_NAME}\0`, "latin1");
    const crcOffset = (encoded.length + 3) & ~3;
    const debuglink = Buffer.alloc(crcOffset + 4);
    encoded.copy(debuglink, 0);
    debuglink[crcOffset - 1] = 0x41;
    debuglink.writeUInt32LE(0x12345678, crcOffset);
    await writeFile(path, elfDebugLinkFixture({ debuglink }));
    const response = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = debugLinkContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result.debuglink).toMatchObject({
      status: "present",
      reason: null,
      filename: { text: FIXTURE_DEBUG_NAME, trust: "observed-untrusted" },
      crc32_hex: "12345678",
    });
    expect(
      evidence.normalized_result.lookup_paths.map((entry) => entry.kind),
    ).toEqual(["build_id", "debug_subdirectory", "global_debug_directory"]);
  },
);

fileInspectionTest(
  "retains partial Evidence and verifies a debug file after budget recovery",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-debug-link-mcp-match-");
    const candidate = elfDebugCandidateFixture();
    const imagePath = join(root, "prog");
    const candidatePath = join(root, "prog.debug");
    await writeFile(
      imagePath,
      elfDebugLinkFixture({
        debuglink: debuglinkSection(FIXTURE_DEBUG_NAME, crc32(candidate), true),
      }),
    );
    await writeFile(candidatePath, candidate);
    const withoutCandidate = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: { path: imagePath, max_candidate_bytes: 64 },
    });
    expect(parseMcpToolError(withoutCandidate).error).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["max_candidate_bytes"] }] },
    });

    const refused = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: {
        path: imagePath,
        candidate_path: candidatePath,
        max_candidate_bytes: 16,
      },
    });
    const refusedError = parseMcpToolError(refused).error;
    expect(refusedError).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_candidate_bytes",
          effective_value: 16,
          unit: "bytes",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default_value: DEFAULT_ELF_DEBUG_CANDIDATE_BYTES,
          applies_at: "next_call",
          required_value: candidate.length,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_elf_debug_link",
          control: "max_candidate_bytes",
        },
      },
    });
    expect(
      (refusedError.details as { limit?: Record<string, unknown> } | undefined)
        ?.limit,
    ).not.toHaveProperty("cli_flag");
    expect(refusedError.details).toMatchObject({
      partial_observation: {
        kind: "retained-evidence",
        evidence_id: expect.any(String),
      },
    });

    const retried = await client.callTool({
      name: "inspect_elf_debug_link",
      arguments: {
        path: imagePath,
        candidate_path: candidatePath,
        max_candidate_bytes: candidate.length,
      },
    });
    expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
    const retriedEvidence = debugLinkContract.outputSchema.parse(
      retried.structuredContent,
    );
    expect(retriedEvidence.parameters).toEqual({
      path: imagePath,
      candidate_path: candidatePath,
      max_candidate_bytes: candidate.length,
    });
    expect(retriedEvidence.normalized_result.verification?.status).toBe(
      "matches",
    );
    expect(retriedEvidence.normalized_result.candidate?.debug_info).toBe(
      "present",
    );
    expect(retriedEvidence.locations).toContainEqual({
      kind: "artifact-path",
      path: candidatePath,
    });
    expect("_meta" in retried ? retried._meta : undefined).toMatchObject({
      provenance: { untrusted_content: true, source: "analysis_target" },
    });
  },
);
