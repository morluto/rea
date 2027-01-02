import { AnalysisCleanupLease } from "../../resources/AnalysisCleanupLease.js";
import { describe, expect, it } from "vitest";
import { readNativeCallRoutes } from "./NativeCallRoutes.js";
import {
  createAnalysisExecution,
  type AnalysisOperation,
} from "../../ports/AnalysisProvider.js";
import { ghidraReferenceEdge } from "../../domain/ghidraValues.fixture.js";
import { asRecord } from "../../kernel/isRecord.js";
import { err, ok } from "../../domain/result.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../../domain/analysisErrorCore.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };
const callReference = (source: string, target: string) => ({
  source_address: source,
  target_address: target,
  target_procedure: { address: target },
  kind: {
    available: true as const,
    provenance: "fixture-reference",
    type: "UNCONDITIONAL_CALL",
    flow: true,
    call: true,
    jump: false,
    data: false,
    read: false,
    write: false,
    indirect: false,
    computed: false,
    external: false,
    conditional: false,
    terminal: false,
    primary: true,
    operand_index: 0,
  },
});

const unavailableCallKind = {
  available: false as const,
  reason: "Reference kind is unavailable.",
};

const typed = { ...provider, id: "typed" };
const fallback = { ...provider, id: "fallback" };
type Reply = Awaited<
  ReturnType<Parameters<typeof readNativeCallRoutes>[0]["execute"]>
>;

const untypedReference = (source: string, target: string) => ({
  ...callReference(source, target),
  kind: unavailableCallKind,
});

const referenceReply = (
  references: readonly object[],
  limitations: readonly string[] = [],
  facts: object = {},
): Reply =>
  ok(
    createAnalysisExecution(
      {
        reference_kinds_available: false,
        references,
        unresolved_calls: [],
        ...facts,
      },
      typed,
      { limitations },
    ),
  );

const calleeReply = (
  callees: unknown,
  limitations: readonly string[] = [],
): Reply => ok(createAnalysisExecution(callees, fallback, { limitations }));

const readRoutes = async (references: Reply, callees?: Reply) => {
  const calls: string[] = [];
  const result = await readNativeCallRoutes(
    {
      execute: async (operation) => {
        calls.push(operation);
        if (operation === "procedure_references") return references;
        if (callees === undefined) throw new Error("Unexpected callee read");
        return callees;
      },
    },
    "0x1000",
  );
  return { result, calls };
};

const observed = (site: string, address: string) => ({
  provider: typed,
  address,
  site,
  relation: "direct_call",
  resolution: "observed",
});
const inferred = (address: string) => ({
  provider: fallback,
  address,
  site: "0x1000",
  relation: "provider_call",
  resolution: "inferred",
});
const referenceLimit = (limitation: string) => ({
  provider: typed,
  operation: "procedure_references",
  limitation,
});
const calleeLimit = (limitation: string) => ({
  provider: fallback,
  operation: "procedure_callees",
  limitation,
});
const failed = (_tag: string) => ({ ok: false, error: { _tag } });

describe("untyped native call route fallback", () => {
  it.each([{ callees: [] }, { callees: ["0x2000"] }])(
    "preserves targetless calls and their provider when fallback callees are $callees",
    async ({ callees }) => {
      const calls: string[] = [];
      const referenceProvider = { ...provider, id: "hopper", name: "Hopper" };
      const signal = new AbortController().signal;
      const unknown = { address: "0x1008", reason: "No static target" };
      const result = await readNativeCallRoutes(
        {
          execute: async (operation, parameters, options) => {
            calls.push(operation);
            expect(parameters.procedure).toBe("0x1000");
            expect(options).toEqual({ signal, selectorOrigin: "provider" });
            return ok(
              createAnalysisExecution(
                operation === "procedure_references"
                  ? {
                      reference_kinds_available: false,
                      references: [],
                      unresolved_calls: [unknown],
                    }
                  : callees,
                operation === "procedure_references"
                  ? referenceProvider
                  : fallback,
                {
                  limitations:
                    operation === "procedure_references"
                      ? ["Reference-kind metadata is incomplete."]
                      : ["Callee enumeration is limited to named functions."],
                },
              ),
            );
          },
        },
        "0x1000",
        signal,
        "provider",
      );
      expect(calls).toEqual(["procedure_references", "procedure_callees"]);
      expect(result).toEqual({
        routes: callees.map((address) => ({
          provider: fallback,
          address,
          site: "0x1000",
          relation: "provider_call",
          resolution: "inferred",
        })),
        unknowns: [{ ...unknown, provider: referenceProvider }],
        limitations: [
          {
            provider: referenceProvider,
            operation: "procedure_references",
            limitation: "Reference-kind metadata is incomplete.",
          },
          {
            provider: fallback,
            operation: "procedure_callees",
            limitation: "Callee enumeration is limited to named functions.",
          },
        ],
        outcome: { ok: true, value: undefined },
      });
    },
  );
});

describe("partially typed native call routes", () => {
  it.each([false, true])(
    "keeps known typed calls when an individual kind is unavailable (aggregate=%s)",
    async (reference_kinds_available) => {
      const { result } = await readRoutes(
        referenceReply(
          [
            callReference("0x1004", "0x2000"),
            untypedReference("0x1008", "0x3000"),
          ],
          ["Some reference kinds are unavailable."],
          { reference_kinds_available },
        ),
        calleeReply(
          ["0x2000", "0x3000", "0x4000"],
          ["Callee enumeration is incomplete."],
        ),
      );
      expect(result).toEqual({
        routes: [
          observed("0x1004", "0x2000"),
          inferred("0x3000"),
          inferred("0x4000"),
        ],
        unknowns: [],
        limitations: [
          referenceLimit("Some reference kinds are unavailable."),
          calleeLimit("Callee enumeration is incomplete."),
        ],
        outcome: { ok: true, value: undefined },
      });
    },
  );

  it("preserves distinct typed sites when fallback overlaps their target", async () => {
    const { result } = await readRoutes(
      referenceReply([
        callReference("0x1004", "0x2000"),
        callReference("0x1008", "0x2000"),
        untypedReference("0x100c", "0x4000"),
      ]),
      calleeReply(["0x2000", "0x3000"]),
    );
    expect(result).toEqual({
      routes: [
        observed("0x1004", "0x2000"),
        observed("0x1008", "0x2000"),
        inferred("0x3000"),
      ],
      unknowns: [],
      limitations: [],
      outcome: { ok: true, value: undefined },
    });
  });
});

describe("native call fallback failures", () => {
  const partial = referenceReply(
    [callReference("0x1004", "0x2000"), untypedReference("0x1008", "0x3000")],
    ["One call kind remains unavailable."],
  );
  const invalid = calleeReply({ callees: "not-an-address-list" }, [
    "Fallback output is truncated.",
  ]);

  it("retains source limitations when fallback output is invalid", async () => {
    const { result } = await readRoutes(
      err(
        new AnalysisCapabilityUnavailableError(
          typed.id,
          "procedure_references",
          "Typed references are unavailable.",
        ),
      ),
      invalid,
    );
    expect(result).toMatchObject({
      routes: [],
      unknowns: [],
      limitations: [calleeLimit("Fallback output is truncated.")],
      outcome: failed("AnalysisOutputError"),
    });
  });

  it.each([
    {
      name: "invalid",
      reply: invalid,
      limits: [calleeLimit("Fallback output is truncated.")],
      tag: "AnalysisOutputError",
    },
    {
      name: "cancelled",
      reply: err(new AnalysisCancelledError("procedure_callees")),
      limits: [],
      tag: "AnalysisCancelledError",
    },
  ])(
    "retains known typed routes when fallback is $name",
    async ({ reply, limits, tag }) => {
      const { result, calls } = await readRoutes(partial, reply);
      expect(result).toMatchObject({
        routes: [observed("0x1004", "0x2000")],
        unknowns: [],
        limitations: [
          referenceLimit("One call kind remains unavailable."),
          ...limits,
        ],
        outcome: failed(tag),
      });
      expect(calls).toEqual(["procedure_references", "procedure_callees"]);
    },
  );
});

describe("native call routes without a fallback read", () => {
  it("preserves computed targets, ambiguity and targetless call sites", async () => {
    const reference = asRecord(ghidraReferenceEdge());
    const { kind } = callReference("0x1004", "0x2000");
    const { result } = await readRoutes(
      referenceReply(
        ["0x2000", "0x3000"].map((address, index) => ({
          ...reference,
          source_address: "0x1004",
          target_address: address,
          target_procedure: { address },
          kind: {
            ...kind,
            type: "COMPUTED_CALL",
            computed: index === 0,
            indirect: index === 1,
          },
        })),
        ["SEH handler targets may be outside the body."],
        {
          unresolved_calls: [{ address: "0x1008", reason: "No static target" }],
        },
      ),
    );
    expect(result).toMatchObject({
      routes: ["0x2000", "0x3000"].map((address) => ({
        provider: typed,
        address,
        relation: "indirect_call",
        resolution: "ambiguous",
      })),
      unknowns: [{ address: "0x1008", provider: typed }],
      limitations: [
        referenceLimit("SEH handler targets may be outside the body."),
      ],
      outcome: { ok: true, value: undefined },
    });
  });

  it.each([
    {
      name: "cancellation",
      reply: err(new AnalysisCancelledError("procedure_references")),
      limitations: [],
      tag: "AnalysisCancelledError",
    },
    {
      name: "malformed output",
      reply: ok(
        createAnalysisExecution({}, typed, {
          limitations: ["Malformed output still has source caveats."],
        }),
      ),
      limitations: [
        referenceLimit("Malformed output still has source caveats."),
      ],
      tag: "AnalysisOutputError",
    },
    {
      name: "omitted unresolved-call observations",
      reply: ok(
        createAnalysisExecution(
          { reference_kinds_available: false, references: [] },
          typed,
        ),
      ),
      limitations: [],
      tag: "AnalysisOutputError",
    },
  ])(
    "stops at $name of the typed read",
    async ({ reply, limitations, tag }) => {
      const { result } = await readRoutes(reply);
      expect(result).toMatchObject({
        routes: [],
        unknowns: [],
        limitations,
        outcome: failed(tag),
      });
    },
  );
});

it.each([false, true])(
  "preserves capability cleanup ownership (incomplete=%s)",
  async (incomplete) => {
    const failure = new AnalysisCapabilityUnavailableError(
      provider.id,
      "procedure_references",
      "Typed references unavailable",
      incomplete
        ? { cleanup: { reason: "release failed", resources: ["route-owner"] } }
        : undefined,
    );
    const owner = {
      cleanupResources: incomplete ? ["route-owner"] : ([] as string[]),
    };
    failure.bindCleanupResourceOwner(owner);
    const lease = new AnalysisCleanupLease(async () => {
      owner.cleanupResources = [];
    }, owner);
    lease.bindCleanupError(failure);
    const calls: string[] = [];
    const analysis = {
      execute: async (operation: AnalysisOperation) => {
        calls.push(operation);
        return operation === "procedure_references"
          ? err(failure)
          : ok(createAnalysisExecution(["0x2000"], provider));
      },
    };
    const result = await readNativeCallRoutes(analysis, "0x1000");
    expect(calls).toEqual(
      incomplete
        ? ["procedure_references"]
        : ["procedure_references", "procedure_callees"],
    );
    if (incomplete) {
      expect(result.outcome).toEqual(err(failure));
      if (result.outcome.ok) throw new Error("Expected retained cleanup error");
      expect(result.outcome.error).toBe(failure);
      expect(result.outcome.error.cleanupResources).toEqual(["route-owner"]);
      await lease.release();
      expect(result.outcome.error.cleanupResources).toEqual([]);
      const recovered = await readNativeCallRoutes(analysis, "0x1000");
      expect(recovered.outcome.ok).toBe(true);
      expect(calls).toEqual([
        "procedure_references",
        "procedure_references",
        "procedure_callees",
      ]);
    } else {
      expect(result.outcome.ok).toBe(true);
      expect(result.routes).toContainEqual(
        expect.objectContaining({
          address: "0x2000",
          relation: "provider_call",
        }),
      );
    }
  },
);
