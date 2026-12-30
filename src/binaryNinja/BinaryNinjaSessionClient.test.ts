import {
  cancelledBy,
  carriedReason,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisProtocolError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { constants as bufferConstants } from "node:buffer";
import {
  createBinaryNinjaTarget,
  RecordingBinaryNinjaMcp,
  renderBinaryNinjaTable,
} from "../../tests/fixtures/binaryNinjaMcp.js";
import { jsonObjectSchema } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { BinaryNinjaConfiguration } from "./BinaryNinjaConfiguration.js";
import { BINARY_NINJA_XREF_LIMITATION } from "./BinaryNinjaProviderCapabilities.js";
import { BinaryNinjaSessionClient } from "./BinaryNinjaSessionClient.js";

const heapCapacity = vi.hoisted(() => ({
  available: undefined as number | undefined,
  stringLimit: undefined as number | undefined,
}));
vi.mock("node:buffer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:buffer")>();
  return {
    ...actual,
    constants: {
      ...actual.constants,
      get MAX_STRING_LENGTH() {
        return heapCapacity.stringLimit ?? actual.constants.MAX_STRING_LENGTH;
      },
    },
  };
});
vi.mock("node:v8", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:v8")>();
  return {
    ...actual,
    getHeapStatistics: () => {
      const heap = actual.getHeapStatistics();
      return heapCapacity.available === undefined
        ? heap
        : { ...heap, total_available_size: heapCapacity.available };
    },
  };
});

afterEach(() => {
  heapCapacity.available = undefined;
  heapCapacity.stringLimit = undefined;
});

const config: BinaryNinjaConfiguration = {
  url: "http://127.0.0.1:24642/mcp",
  headers: {},
  timeoutMs: 1000,
  maxInputBytes: 1024 * 1024,
};

const fixture = async (settings: Partial<BinaryNinjaConfiguration> = {}) => {
  const { target, bytes } = await createBinaryNinjaTarget();
  const producer = new RecordingBinaryNinjaMcp(target, bytes);
  const client = new BinaryNinjaSessionClient(
    { ...config, ...settings },
    target,
    producer,
  );
  return { target, producer, client };
};

const value = async (
  client: BinaryNinjaSessionClient,
  operation: Parameters<BinaryNinjaSessionClient["execute"]>[0],
  parameters: Parameters<BinaryNinjaSessionClient["execute"]>[1] = {},
) => {
  const result = await client.execute(operation, parameters);
  if (!result.ok) throw result.error;
  return result.value;
};

it("rejects array selectors before connecting to the GUI", async () => {
  const { client, producer } = await fixture();
  try {
    for (const [operation, key, selector] of [
      ["procedure_address", "procedure", "main"],
      ["xrefs", "address", "0x401000"],
    ] as const) {
      const result = await client.execute(operation, { [key]: [selector] });
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError", issues: [{ path: [key] }] },
      });
    }
    expect(producer.connected).toBe(false);
    expect(producer.calls).toEqual([]);
  } finally {
    expect((await client.close()).ok).toBe(true);
  }
});

it.each([
  "list_procedures",
  "procedure_pseudo_code",
  "procedure_assembly",
] as const)(
  "rejects paged %s before retaining replies beyond available capacity",
  async (operation) => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    const original = producer.call.bind(producer);
    let pages = 0;
    producer.call = async (name, args) => {
      const reply = await original(name, args);
      const tool =
        operation === "list_procedures"
          ? "bn_function_list"
          : operation === "procedure_pseudo_code"
            ? "bn_function_decompile"
            : "bn_function_disassembly";
      if (name === tool) {
        pages++;
        heapCapacity.available = 1;
      }
      return reply;
    };
    try {
      const result = await client.execute(
        operation,
        operation === "list_procedures" ? {} : { procedure: "0x401000" },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisResourceConstraintError" },
      });
      expect(pages).toBe(1);
    } finally {
      heapCapacity.available = undefined;
      expect((await client.close()).ok).toBe(true);
    }
  },
);

describe("Binary Ninja target binding", () => {
  it("retains the original view fields in evidence alongside validated addresses", async () => {
    const { client, producer } = await fixture();
    Object.defineProperty(producer.views[0], "__proto__", {
      value: "reported",
      enumerable: true,
    });
    producer.views[0]!.start = "0x00400000";
    try {
      const execution = await value(client, "list_procedures");
      const raw = jsonObjectSchema.parse(execution.rawResult);
      for (const key of ["view_before", "view_after"]) {
        const view = jsonObjectSchema.parse(raw[key]);
        expect(Object.entries(view)).toContainEqual(["__proto__", "reported"]);
        expect(view.start).toBe("0x00400000");
      }
    } finally {
      await client.close();
    }
  });

  it("checks that a cached open item still belongs to the target before reading it", async () => {
    const { client, producer } = await fixture();
    try {
      await value(client, "health");
      const path = producer.openPath;
      producer.openPath += ".other";
      const start = producer.calls.length;
      expect(await client.execute("list_procedures", {})).toMatchObject({
        ok: false,
        error: { diagnostics: { reason: "target_not_open" } },
      });
      expect(
        producer.calls.slice(start).map((call) => call.name),
      ).not.toContain("bn_memory_read");
      producer.openPath = path;
      expect((await value(client, "list_procedures")).result).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  it("retains only partial evidence when the path changes during analysis", async () => {
    const { client, producer } = await fixture();
    producer.beforeCall = (name) => {
      if (name === "bn_function_list") producer.openPath += ".other";
    };
    try {
      expect(await client.execute("list_procedures", {})).toMatchObject({
        ok: false,
        error: {
          operation: "verify_target",
          diagnostics: { reason: "target_not_open" },
          partialObservation: {
            normalized_result: { target_binding: { status: "not_verified" } },
          },
        },
      });
    } finally {
      await client.close();
    }
  });

  it("uses the current recommended analysis view on a warm connection", async () => {
    const { client, producer } = await fixture();
    try {
      await value(client, "health");
      const old = producer.views[0]!;
      producer.views.push({ ...old, handle: "updated", recommended: true });
      old.recommended = false;
      const read = await value(client, "list_procedures");
      expect(read.rawResult).toMatchObject({
        view_before: { handle: "updated" },
        view_after: { handle: "updated" },
      });
    } finally {
      await client.close();
    }
  });

  it.each(["unchanged", "switched", "closed", "active lookup"] as const)(
    "restores only a live analyst selection after reconnecting (%s)",
    async (change) => {
      const { client, producer } = await fixture();
      producer.views.push({
        ...producer.views[0]!,
        handle: "previous",
        recommended: false,
      });
      producer.active = "previous";
      try {
        await value(client, "health");
        expect(producer.active).toBe("view_1");
        producer.connected = false;
        if (change === "switched") producer.active = "view_2";
        if (change === "active lookup") {
          producer.beforeCall = (name) => {
            if (name === "bn_binary_view_list") producer.active = null;
            if (name === "bn_binary_view_get_active") {
              producer.active = "view_1";
              delete producer.beforeCall;
            }
          };
        }
        if (change === "closed") producer.views.pop();
        await value(client, "list_procedures");
        expect(producer.active).toBe("view_1");
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
      if (change === "closed") {
        expect(producer.active).toBe("view_1");
        expect(
          producer.calls.some(
            ({ name, args }) =>
              name === "bn_binary_view_set_active" &&
              args.binaryView === "previous",
          ),
        ).toBe(false);
      } else {
        expect(producer.active).toBe(
          change === "switched" ? "view_2" : "previous",
        );
      }
    },
  );

  it("rediscovers the target and prior selection after the connection is retired", async () => {
    const { client, producer } = await fixture();
    producer.active = "view_2";
    try {
      await value(client, "health");
      producer.connected = false;
      producer.views[0]!.handle = "new-session";
      producer.views.push({
        ...producer.views[0]!,
        handle: "user-selection",
        recommended: false,
      });
      producer.active = "user-selection";
      expect((await value(client, "list_procedures")).result).toHaveLength(2);
      expect(producer.connected).toBe(true);
      expect(producer.active).toBe("new-session");
    } finally {
      await client.close();
    }
    expect(producer.active).toBe("user-selection");
  });

  it.each(["completed", "failed"])(
    "preserves a GUI switch during a %s final Raw read across retry and close",
    async (mode) => {
      const { client, producer } = await fixture();
      producer.active = "view_2";
      producer.views.push({
        ...producer.views[0]!,
        handle: "user-selection",
        recommended: false,
      });
      const original = producer.call.bind(producer);
      let reads = 0;
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        if (name === "bn_memory_read" && ++reads === 2) {
          producer.active = "user-selection";
          if (mode === "failed") throw new AnalysisProtocolError("read failed");
        }
        return reply;
      };
      try {
        expect(await client.execute("list_procedures", {})).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisProtocolError" },
        });
        expect(producer.active).toBe("user-selection");
        expect((await value(client, "list_procedures")).result).toHaveLength(2);
      } finally {
        await client.close();
      }
      expect(producer.active).toBe("user-selection");
    },
  );

  it.each(["view_1", "view_2"])(
    "refuses %s when selection reports a different open item than the inventory",
    async (handle) => {
      const { client, producer } = await fixture();
      const original = producer.call.bind(producer);
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        if (name !== "bn_binary_view_set_active" || args.binaryView !== handle)
          return reply;
        return {
          text: null,
          structured: {
            changed: true,
            binaryView: {
              ...producer.views.find((v) => v.handle === handle),
              openItem: "other-file",
              modified: false,
              analysisModified: false,
            },
          },
        };
      };
      try {
        expect(await client.execute("list_procedures", {})).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisProtocolError" },
        });
        expect(producer.calls.map(({ name }) => name)).not.toContain(
          "bn_memory_read",
        );
        expect(producer.calls.map(({ name }) => name)).not.toContain(
          "bn_function_list",
        );
      } finally {
        await client.close();
      }
    },
  );

  it("rediscovers the analysis view after reopening a digest-mismatched target", async () => {
    const { client, producer } = await fixture();
    const original = producer.rawBytes;
    producer.rawBytes = Buffer.alloc(original.length);
    producer.active = "view_2";
    try {
      expect(await client.execute("list_procedures", {})).toMatchObject({
        ok: false,
        error: { diagnostics: { reason: "target_digest_mismatch" } },
      });
      producer.rawBytes = original;
      producer.views[0]!.handle = "reopened";
      producer.active = "reopened";
      expect((await value(client, "list_procedures")).result).toHaveLength(2);
      expect(producer.active).toBe("reopened");
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
    expect(producer.active).toBe("reopened");
  });

  it("keeps a digest mismatch when the caller cancels during view restoration", async () => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    producer.rawBytes = Buffer.from(producer.rawBytes).fill(0, 0, 4);
    const controller = new AbortController();
    let readRaw = false;
    producer.beforeCall = (name) => {
      if (name === "bn_memory_read") readRaw = true;
      if (readRaw && name === "bn_binary_view_set_active")
        controller.abort("cancel during restore");
    };
    try {
      const result = await client.execute(
        "list_procedures",
        {},
        { signal: controller.signal },
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "ProviderAdapterError",
          operation: "verify_target",
          diagnostics: { reason: "target_digest_mismatch" },
          userMessage: expect.stringContaining(
            "do not match the selected target",
          ),
        },
      });
      expect(controller.signal.aborted).toBe(true);
      expect(producer.active).toBe("view_1");
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("accounts for earlier pages when admitting the next inventory page", async () => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    const template = producer.functions[0]!;
    producer.functions = Array.from({ length: 30 }, (_, index) => ({
      ...template,
      address: `0x${(0x401000 + index * 256).toString(16)}`,
      name: "f".repeat(400),
    }));
    producer.pageSize = 1;
    heapCapacity.available = 100000;
    const start = producer.calls.length;
    try {
      expect(await client.execute("list_procedures", {})).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisResourceConstraintError" },
      });
      const pages = producer.calls
        .slice(start)
        .filter(({ name }) => name === "bn_function_list");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.length).toBeLessThan(30);
    } finally {
      heapCapacity.available = undefined;
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("binds the open file by its Raw view digest and never calls mutation tools", async () => {
    const { client, producer } = await fixture();
    const execution = await value(client, "procedure_address", {
      procedure: "main",
    });
    expect(execution.result).toBe("0x401000");
    const called = new Set(producer.calls.map(({ name }) => name));
    for (const name of called)
      expect(name).toMatch(
        /^bn_(open_item_list|binary_view_(list|get_active|set_active)|analysis_status|memory_read|function_(list|search|info))$/u,
      );
    expect(
      producer.calls.filter(
        ({ name, args }) => name === "bn_memory_read" && args.address === "0x0",
      ),
    ).toHaveLength(2);
    expect(producer.active).toBe("view_1");
  });

  it("refuses a file whose loaded bytes differ from the selected target", async () => {
    const { client, producer } = await fixture();
    producer.rawBytes = Buffer.from(producer.rawBytes).fill(0, 0, 4);
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(ProviderAdapterError);
    expect(result.error.diagnostics).toMatchObject({
      reason: "target_digest_mismatch",
    });
    expect(producer.active).toBe("view_1");
  });

  it("rejects bytes patched after the first successful request", async () => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    producer.rawBytes = Buffer.from(producer.rawBytes).fill(0, 0, 4);
    const callsBefore = producer.calls.length;
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error.diagnostics).toMatchObject({
        reason: "target_digest_mismatch",
      });
    expect(
      producer.calls.slice(callsBefore).map(({ name }) => name),
    ).not.toContain("bn_function_list");
    expect(producer.active).toBe("view_1");
    expect((await client.close()).ok).toBe(true);
  });

  it("rejects bytes patched during a request and retains only partial evidence", async () => {
    const { client, producer } = await fixture();
    producer.beforeCall = (name) => {
      if (name === "bn_function_list")
        producer.rawBytes = Buffer.from(producer.rawBytes).fill(0, 0, 4);
    };
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.diagnostics).toMatchObject({
        reason: "target_digest_mismatch",
      });
      expect(result.error.partialObservation).toMatchObject({
        normalized_result: { target_binding: { status: "not_verified" } },
      });
    }
    expect(producer.active).toBe("view_1");
    expect((await client.close()).ok).toBe(true);
  });

  it.each(["before selection", "after selection"])(
    "recovers the analysis view if leaving Raw times out %s",
    async (phase) => {
      const { client, producer } = await fixture();
      producer.active = "view_1";
      const original = producer.call.bind(producer);
      const timeout = new AnalysisTimeoutError(
        "bn_binary_view_set_active",
        1000,
      );
      let failed = false;
      producer.call = async (name, args) => {
        if (
          !failed &&
          producer.active === "view_2" &&
          name === "bn_binary_view_set_active" &&
          args.binaryView === "view_1"
        ) {
          failed = true;
          if (phase === "after selection") await original(name, args);
          throw timeout;
        }
        return original(name, args);
      };
      try {
        const result = await client.execute("health", {});
        if (result.ok) throw new Error("Expected the selection timeout");
        expect(result.error).toBe(timeout);
        expect(producer.active).toBe("view_1");
      } finally {
        await client.close();
      }
      expect(producer.active).toBe("view_1");
    },
  );

  it.each(["close", "retry", "lost reply", "user switch"])(
    "recovers the original view after a Raw read and its restore both fail: %s",
    async (mode) => {
      const { client, producer } = await fixture();
      producer.active = "view_1";
      const call = producer.call.bind(producer);
      let failedRead = false;
      let failedRestore = false;
      producer.call = async (name, args) => {
        if (!failedRead && name === "bn_memory_read") {
          failedRead = true;
          throw new AnalysisProtocolError("Raw read failed");
        }
        if (
          failedRead &&
          !failedRestore &&
          name === "bn_binary_view_set_active"
        ) {
          failedRestore = true;
          if (mode === "lost reply") await call(name, args);
          throw new AnalysisTimeoutError(name, 1000);
        }
        return call(name, args);
      };
      try {
        expect(await client.execute("health", {})).toMatchObject({
          ok: false,
          error: { message: "Raw read failed" },
        });
        expect(failedRestore).toBe(true);
        expect(producer.active).toBe(
          mode === "lost reply" ? "view_1" : "view_2",
        );
        if (mode === "retry") await value(client, "health");
        if (mode === "user switch") {
          producer.views.push({
            ...producer.views[0]!,
            handle: "other",
            recommended: false,
          });
          producer.active = "other";
        }
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
      expect(producer.active).toBe(mode === "user switch" ? "other" : "view_1");
    },
  );

  it("does not overwrite a switch during the final analysis status check", async () => {
    const { client, producer } = await fixture();
    producer.views.push({
      ...producer.views[0]!,
      handle: "user-selection",
      recommended: false,
    });
    let checks = 0;
    producer.beforeCall = (name) => {
      if (name === "bn_analysis_status" && ++checks === 2)
        producer.active = "user-selection";
    };
    try {
      const result = await client.execute("list_procedures", {});
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisProtocolError",
          partialObservation: {
            normalized_result: { target_binding: { status: "not_verified" } },
          },
        },
      });
    } finally {
      await client.close();
    }
    expect(producer.active).toBe("user-selection");
  });

  it("restores the analysis view when cancellation arrives with the final Raw read", async () => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    const controller = new AbortController();
    producer.beforeCall = (name) => {
      if (name === "bn_memory_read") controller.abort("cancel identity check");
    };
    const result = await client.execute(
      "list_procedures",
      {},
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(producer.active).toBe("view_1");
    expect((await client.close()).ok).toBe(true);
  });
});

describe("Binary Ninja startup and lifecycle", () => {
  it.each(["stalled", "changing total"])(
    "rejects %s startup pages and allows cleanup",
    async (mode) => {
      const { client, producer } = await fixture();
      producer.pageSize = 1;
      let pages = 0;
      producer.beforeCall = (name) => {
        if (name !== "bn_binary_view_list") return;
        pages++;
        if (pages > 2) throw new Error("Fixture stopped a repeated page");
        if (pages === 2) {
          if (mode === "stalled") producer.pageSize = 0;
          else producer.views.pop();
        }
      };
      const result = await client.execute("list_procedures", {});
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error.message).toContain(
          mode === "stalled" ? "did not advance" : "changed its total",
        );
      expect(pages).toBe(2);
      expect((await client.close()).ok).toBe(true);
      expect(producer.closes).toBe(1);
    },
  );

  it("names the target when it is not open and retries after it opens", async () => {
    const { client, producer } = await fixture();
    const path = producer.openPath;
    producer.openPath = "/elsewhere/other.elf";
    const first = await client.execute("list_procedures", {});
    expect(first.ok).toBe(false);
    if (!first.ok)
      expect(first.error.diagnostics).toMatchObject({
        reason: "target_not_open",
      });
    producer.openPath = path;
    expect((await value(client, "list_procedures")).result).toHaveLength(2);
  });

  it("checks the verified GUI MCP 0.1.0 tool subset before opening the target", async () => {
    const { client, producer } = await fixture();
    const verified = producer.tools;
    producer.tools = [];
    try {
      const result = await client.execute("health", {});
      if (result.ok) throw new Error("Expected a missing tool refusal");
      expect(result.error.diagnostics).toMatchObject({
        missing_tools: verified,
      });
      expect(producer.calls).toHaveLength(0);
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("reports missing built-in tools before reading any target data", async () => {
    const { client, producer } = await fixture();
    producer.tools = producer.tools.filter(
      (name) => name !== "bn_function_decompile",
    );
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.diagnostics).toMatchObject({
      missing_tools: ["bn_function_decompile"],
    });
    expect(producer.calls).toHaveLength(0);
  });

  it("bounds identity hashing by maxInputBytes", async () => {
    const { client, producer } = await fixture({ maxInputBytes: 8 });
    const result = await client.execute("list_procedures", {});
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: {
          max_input_bytes: 8,
          required_value: producer.rawBytes.length,
        },
      },
    });
    expect((await client.close()).ok).toBe(true);
  });

  it("requires settled analysis", async () => {
    const { client, producer } = await fixture();
    producer.analysisState = "AnalyzeState";
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("still running");
  });

  it("keeps only partial evidence if analysis restarts during a read", async () => {
    const { client, producer } = await fixture();
    producer.beforeCall = (name) => {
      if (name === "bn_function_list") producer.analysisState = "AnalyzeState";
    };
    try {
      expect(await client.execute("list_procedures", {})).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisProtocolError",
          partialObservation: { normalized_result: { status: "partial" } },
        },
      });
    } finally {
      await client.close();
    }
  });

  it("re-selects its view after another client switches it, and rejects a switch during a request", async () => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    producer.active = "view_2";
    expect((await value(client, "list_procedures")).result).toHaveLength(2);
    producer.beforeCall = (name) => {
      if (name === "bn_function_list") producer.active = "view_2";
    };
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisProtocolError);
  });

  it.each([
    { restore: "timeout", change: "none", retry: false },
    { restore: "lost reply", change: "none", retry: false },
    { restore: "timeout", change: "after failure", retry: false },
    { restore: "timeout", change: "after failure", retry: true },
    { restore: "success", change: "after failure", retry: true },
    { restore: "skipped", change: "during read", retry: true },
  ] as const)(
    "restores the latest selection after a failed Raw read ($restore, switch $change, retry $retry)",
    async ({ restore, change, retry }) => {
      const { client, producer } = await fixture();
      for (const handle of ["previous", "other"]) {
        producer.views.push({
          ...producer.views[0]!,
          handle,
          recommended: false,
        });
      }
      producer.active = "previous";
      const original = producer.call.bind(producer);
      const readFailure = new AnalysisProtocolError("Raw read failed");
      let readFailed = false;
      let restoreAttempted = false;
      producer.call = async (name, args) => {
        if (!readFailed && name === "bn_memory_read") {
          readFailed = true;
          if (change === "during read") producer.active = "other";
          throw readFailure;
        }
        if (
          readFailed &&
          !restoreAttempted &&
          producer.active === "view_2" &&
          name === "bn_binary_view_set_active" &&
          args.binaryView === "view_1"
        ) {
          restoreAttempted = true;
          if (restore === "lost reply") await original(name, args);
          if (restore === "lost reply" || restore === "timeout")
            throw new AnalysisTimeoutError(name, 10);
        }
        return original(name, args);
      };
      try {
        const result = await client.execute("health", {});
        expect(result).toMatchObject({ ok: false, error: readFailure });
        expect(restoreAttempted).toBe(restore !== "skipped");
        if (restore === "skipped") expect(producer.active).toBe("other");
        else
          expect(producer.active).toBe(
            restore === "timeout" ? "view_2" : "view_1",
          );
        if (change === "after failure") producer.active = "other";
        if (retry) await value(client, "list_procedures");
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
      expect(producer.active).toBe(change === "none" ? "previous" : "other");
    },
  );

  it("restores the previous shared selection on close", async () => {
    const { client, producer } = await fixture();
    producer.active = "view_2";
    await value(client, "list_procedures");
    expect(producer.active).toBe("view_1");
    expect((await client.close()).ok).toBe(true);
    expect(producer.active).toBe("view_2");
    expect(producer.closes).toBe(1);
  });

  it.each([false, true])(
    "preserves a later GUI selection on close (another read: %s)",
    async (readAgain) => {
      const { client, producer } = await fixture();
      producer.active = "view_2";
      await value(client, "list_procedures");
      producer.views.push({
        ...producer.views[0]!,
        handle: "user-selection",
        recommended: false,
      });
      producer.active = "user-selection";
      if (readAgain) await value(client, "list_procedures");
      expect((await client.close()).ok).toBe(true);
      expect(producer.active).toBe("user-selection");
    },
  );
});

describe("Binary Ninja operations", () => {
  it.each(["name: 123", "arch: null"])(
    "rejects malformed function identity %s",
    async (field) => {
      const { client, producer } = await fixture();
      const original = producer.call.bind(producer);
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        if (name !== "bn_function_info") return reply;
        const key = field.split(":")[0];
        return {
          ...reply,
          text: reply
            .text!.split("\n")
            .map((line) => (line.startsWith(`${key}: `) ? field : line))
            .join("\n"),
        };
      };
      try {
        expect(
          await client.execute("procedure_address", { procedure: "0x401000" }),
        ).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisOutputError" },
        });
      } finally {
        await client.close();
      }
    },
  );

  it("drains every page and rejects a total that changes while paging", async () => {
    const { client, producer } = await fixture();
    producer.pageSize = 1;
    expect((await value(client, "list_procedures")).result).toEqual([
      { address: "0x401000", value: "main" },
      { address: "0x401100", value: "helper, with (parens)" },
    ]);
    let pages = 0;
    producer.beforeCall = (name) => {
      if (name === "bn_function_list" && ++pages === 2)
        producer.functions = [...producer.functions, ...producer.functions];
    };
    const result = await client.execute("list_procedures", {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("total");
  });

  it.each(["missing", "ambiguous"])(
    "rejects a switched view before reporting a name as %s",
    async (mode) => {
      const { client, producer } = await fixture();
      try {
        const params = { procedure: "main" };
        expect((await value(client, "procedure_address", params)).result).toBe(
          "0x401000",
        );
        producer.beforeCall = (name) => {
          if (name !== "bn_function_search") return;
          producer.active = "view_2";
          producer.functions =
            mode === "missing"
              ? []
              : producer.functions.map((fn) => ({ ...fn, name: "main" }));
        };
        const result = await client.execute("procedure_address", params);
        expect(result).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisProtocolError",
            partialObservation: {
              normalized_result: { target_binding: { status: "not_verified" } },
            },
          },
        });
      } finally {
        await client.close();
      }
    },
  );

  it("matches names exactly instead of evaluating them as expressions", async () => {
    const { client, producer } = await fixture();
    expect(
      (
        await value(client, "procedure_address", {
          procedure: "helper, with (parens)",
        })
      ).result,
    ).toBe("0x401100");
    expect(
      producer.calls.some(
        ({ name, args }) =>
          name === "bn_function_info" &&
          args.function === "helper, with (parens)",
      ),
    ).toBe(false);
    const missing = await client.execute("procedure_address", {
      procedure: "main+4",
    });
    if (missing.ok) throw new Error("Expected an unresolved name");
    expect(missing.error).toBeInstanceOf(AnalysisInputError);
    expect(missing.error.partialObservation).toBeUndefined();
    const projected = projectAnalysisError(missing.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining(
        "No Binary Ninja function has this exact name",
      ),
      remediation: { action: expect.stringContaining("search_procedures") },
      details: {
        issues: [
          expect.objectContaining({ observed: { procedure: "main+4" } }),
        ],
      },
    });
    expect(projected.recovery).toBeUndefined();
  });

  it("reports a non-entry address with procedure lookup recovery", async () => {
    const { client } = await fixture();
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "0x00401001",
    });
    if (result.ok) throw new Error("Expected an unresolved entry address");
    const projected = projectAnalysisError(result.error, "invocation");
    expect(projected).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("starts at this address"),
      remediation: { action: expect.stringContaining("entry address") },
      details: {
        issues: [
          expect.objectContaining({ observed: { procedure: "0x00401001" } }),
        ],
      },
    });
    expect(projected.recovery).toBeUndefined();
  });

  it("reports the entry addresses that resolve an ambiguous function name", async () => {
    const { client, producer } = await fixture();
    producer.functions = producer.functions.map((fn) => ({
      ...fn,
      name: "shared",
    }));
    const result = await client.execute("procedure_address", {
      procedure: "shared",
    });
    if (result.ok) throw new Error("Expected an ambiguous function name");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      remediation: {
        action: expect.stringContaining("details.refusal.candidates"),
      },
      details: {
        issues: [
          expect.objectContaining({ observed: { procedure: "shared" } }),
        ],
        refusal: {
          kind: "ambiguous_selector",
          field: ["procedure"],
          candidates: ["0x401000", "0x401100"],
        },
      },
    });
    expect(projected.recovery).toBeUndefined();
    expect(
      (await value(client, "procedure_address", { procedure: "0x401100" }))
        .result,
    ).toBe("0x401100");
  });

  it("keeps input-contract recovery for a missing procedure argument", async () => {
    const { client, producer } = await fixture();
    const result = await client.execute("procedure_address", {});
    if (result.ok) throw new Error("Expected a missing argument error");
    expect(projectAnalysisError(result.error).recovery).toEqual({
      kind: "inspect_input_contract",
      operation: "procedure_address",
    });
    expect(producer.calls).toHaveLength(0);
  });

  it("returns rendered pseudocode and normalized instruction lines", async () => {
    const { client } = await fixture();
    expect(
      (await value(client, "procedure_pseudo_code", { procedure: "main" }))
        .result,
    ).toBe("  int32_t main()\n\n{\n    return helper(1);\n}");
    expect(
      (await value(client, "procedure_assembly", { procedure: "0x401000" }))
        .result,
    ).toBe(
      "0x401000: push    rbp\n0x401001: call    helper\n0x401006: ret     ",
    );
  });

  it.each([1000, 6, 4, 3])(
    "checks trimmed code edges from Free 6.0.10905 and keeps interior spacing with page size %i",
    async (pageSize) => {
      const { client, producer } = await fixture();
      producer.pageSize = pageSize;
      producer.trimCodeEdges = true;
      const body = [
        "  int32_t rea_branch(int value)",
        "",
        "{",
        "    if (value <= 3)",
        "        return rea_leaf(-(value));",
        "",
        "    return rea_leaf(value);",
        "}",
      ];
      producer.functions[0] = {
        ...producer.functions[0]!,
        name: "rea_branch",
        pseudocode: ["", ...body, ""],
        disassembly: [
          "",
          "  int32_t rea_branch(int value)",
          "",
          "0x401000  push    rbp",
          "0x401001  call    rea_leaf",
          "",
          "0x401006  ret",
          "",
        ],
      };
      try {
        const selected = { procedure: "rea_branch" };
        const pseudo = await value(client, "procedure_pseudo_code", selected);
        expect(pseudo.result).toBe(body.join("\n"));
        expect(pseudo.rawResult).toMatchObject({
          observations: expect.arrayContaining([
            expect.objectContaining({
              tool: "bn_function_decompile",
              arguments: expect.objectContaining({ offset: 0, limit: 1 }),
            }),
          ]),
        });
        expect(
          (await value(client, "procedure_assembly", selected)).result,
        ).toBe(
          "0x401000: push    rbp\n0x401001: call    rea_leaf\n0x401006: ret",
        );
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it("anchors a trailing run of blank lines across the final two code pages", async () => {
    const { client, producer } = await fixture();
    producer.trimCodeEdges = true;
    const body = [
      "int32_t main() {",
      ...Array.from({ length: 996 }, (_, i) => `    value += ${String(i)};`),
      "}",
    ];
    producer.functions[0] = {
      ...producer.functions[0]!,
      pseudocode: ["", ...body, "", "", ""],
    };
    try {
      const code = await value(client, "procedure_pseudo_code", {
        procedure: "main",
      });
      expect(code.result).toBe(body.join("\n"));
      expect(producer.calls).toContainEqual({
        name: "bn_function_decompile",
        args: expect.objectContaining({ offset: 998, limit: 4 }),
      });
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("rejects an empty final page when an overlapping read reveals a missing brace", async () => {
    const { client, producer } = await fixture();
    producer.pageSize = 4;
    const original = producer.call.bind(producer);
    producer.call = async (name, args) => {
      const reply = await original(name, args);
      return name === "bn_function_decompile" && args.offset === 4
        ? { ...reply, text: reply.text!.replace("}\n", "") }
        : reply;
    };
    try {
      expect(
        await client.execute("procedure_pseudo_code", { procedure: "main" }),
      ).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisProtocolError" },
      });
      expect(producer.calls).toContainEqual({
        name: "bn_function_decompile",
        args: expect.objectContaining({ offset: 3, limit: 2 }),
      });
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it.each([
    ["instruction", 1, "0x401001  call    helper\n", ""],
    ["function", 2, 'function: "0x401000"', 'function: "0x401100"'],
    ["total", 2, "total: 7", "total: 8"],
    ["anchor", 2, "int32_t main()", "int64_t main()"],
    [
      "count",
      2,
      "count: 2\ntotal: 7\nnextOffset: 2",
      "count: 1\ntotal: 7\nnextOffset: 1",
    ],
  ] as const)(
    "rejects a trimmed disassembly with an inconsistent %s",
    async (_field, read, from, to) => {
      const { client, producer } = await fixture();
      producer.trimCodeEdges = true;
      const fn = producer.functions[0]!;
      producer.functions[0] = {
        ...fn,
        disassembly: ["", ...fn.disassembly, ""],
      };
      const original = producer.call.bind(producer);
      let reads = 0;
      let changed = false;
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        if (name !== "bn_function_disassembly" || ++reads !== read)
          return reply;
        const text = reply.text!.replace(from, to);
        changed = text !== reply.text;
        return { ...reply, text };
      };
      try {
        expect(
          await client.execute("procedure_assembly", { procedure: "main" }),
        ).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisProtocolError",
            partialObservation: { normalized_result: { status: "partial" } },
          },
        });
        expect(changed).toBe(true);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it.each(["0x401001\tcall    helper", "0x401001  ", "0x401001     "])(
    "rejects a malformed instruction between valid lines: %j",
    async (line) => {
      const { client, producer } = await fixture();
      producer.functions[0] = {
        ...producer.functions[0]!,
        disassembly: ["0x401000  push    rbp", line, "0x401006  ret"],
      };
      try {
        expect(
          await client.execute("read_function_instructions", {
            procedure: "main",
          }),
        ).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisProtocolError" },
        });
      } finally {
        await client.close();
      }
    },
  );
});

describe("Binary Ninja relationships, strings and dossiers", () => {
  it.each(["callers", "callees"] as const)(
    "reports partial %s when architectures share an entry address",
    async (direction) => {
      const { client, producer } = await fixture();
      producer.functions[0] = {
        ...producer.functions[0]!,
        [direction]: [
          ["0x401001", "f (0x401200 (armv7)), g (0x401200 (thumb2))"],
        ],
      };
      try {
        const result = await value(client, `procedure_${direction}`, {
          procedure: "main",
        });
        expect(result.result).toEqual(["0x401200"]);
        expect(result.relationshipCoverage).toMatchObject({
          status: "partial",
          limited_directions: [direction],
        });
      } finally {
        await client.close();
      }
    },
  );
  it.each(["bn_symbol_list_at", "bn_data_xrefs_to"])(
    "rejects a %s reply for a different address, including empty results",
    async (tool) => {
      const { client, producer } = await fixture();
      const original = producer.call.bind(producer);
      producer.call = (name, args) =>
        original(name, name === tool ? { ...args, address: "0x402000" } : args);
      try {
        const result = await client.execute("procedure_callers", {
          procedure: "0x403000",
        });
        expect(result).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisProtocolError" },
        });
      } finally {
        await client.close();
      }
    },
  );

  it("resolves callers, callees and import slots through their symbols", async () => {
    const { client, producer } = await fixture();
    producer.pageSize = 1;
    try {
      const callees = await value(client, "procedure_callees", {
        procedure: "0x401100",
      });
      expect(callees.result).toEqual(["0x403000"]);
      expect(callees.relationshipCoverage).toEqual({ status: "complete" });
      const callers = await value(client, "procedure_callers", {
        procedure: "0x401100",
      });
      expect(callers.result).toEqual(["0x401000"]);
      const importCallers = await value(client, "procedure_callers", {
        procedure: "0x00403000",
      });
      expect(importCallers.result).toEqual(["0x401100"]);
      expect(importCallers.locations).toContainEqual({
        kind: "address",
        address: "0x403000",
      });
      expect(importCallers.relationshipCoverage).toMatchObject({
        status: "complete",
        discovery: {
          callers: {
            status: "partial",
            reason: expect.stringContaining("code references"),
          },
        },
      });
      expect(importCallers.limitations).toContainEqual(
        expect.stringContaining("code references"),
      );
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("attributes data references and direct calls to unnamed addresses", async () => {
    const { client, producer } = await fixture();
    producer.dataXrefs.set("0x402000", ["0x401000"]);
    try {
      expect(
        await client.execute("procedure_callers", { procedure: "0x402000" }),
      ).toMatchObject({
        ok: true,
        value: {
          result: ["0x401000"],
          relationshipCoverage: {
            discovery: { callers: { status: "partial" } },
          },
        },
      });
      producer.symbols.clear();
      expect(
        (await value(client, "procedure_callers", { procedure: "0x403000" }))
          .result,
      ).toEqual(["0x401100"]);
    } finally {
      await client.close();
    }
  });

  it("attributes non-call references to an exact symbol only inside analyzed blocks", async () => {
    const { client, producer } = await fixture();
    const [main, helper] = producer.functions;
    producer.functions = [
      { ...main!, blocks: [["0x401000", "0x401007"]] },
      {
        ...helper!,
        blocks: [
          ["0x401100", "0x401103"],
          ["0x401107", "0x40110d"],
        ],
      },
    ];
    producer.symbols.set("0x403010", {
      name: "input_label",
      type: "DataSymbol",
    });
    producer.symbols.set("0x403020", {
      name: "unused_label",
      type: "DataSymbol",
    });
    producer.dataXrefs.set("0x403010", ["0x401006", "0x401103", "0x402100"]);
    try {
      const result = await value(client, "procedure_callers", {
        procedure: "input_label",
      });
      expect(result.result).toEqual(["0x401000"]);
      expect(result.relationshipCoverage).toMatchObject({
        status: "complete",
        discovery: {
          callers: {
            status: "partial",
            reason: expect.stringContaining("code references"),
          },
        },
      });
      expect(result.limitations).toContainEqual(
        expect.stringContaining("code references"),
      );
      expect(
        (
          await value(client, "procedure_callers", {
            procedure: "unused_label",
          })
        ).result,
      ).toEqual([]);
      expect(
        await client.execute("procedure_callers", {
          procedure: "0x403030",
        }),
      ).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError" },
      });
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("keeps distinct full names and import roles across list and address queries", async () => {
    const { client, producer } = await fixture();
    producer.symbols.set("0x403000", {
      name: "puts",
      fullName: "libc::puts",
      type: "ImportAddressSymbol",
    });
    producer.symbols.set("0x403010", { name: "puts", type: "ExternalSymbol" });
    const slot = [
      { address: "0x403000", value: "puts", import_role: "slot" },
      { address: "0x403000", value: "libc::puts", import_role: "slot" },
    ];
    try {
      expect((await value(client, "list_names")).result).toEqual([
        ...slot,
        { address: "0x403010", value: "puts", import_role: "placeholder" },
      ]);
      expect(
        (await value(client, "list_names", { address: "0x403000" })).result,
      ).toEqual(slot);
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("resolves an import name to its slot and rejects ambiguity between real slots", async () => {
    const { client, producer } = await fixture();
    producer.symbols.set("0x403010", { name: "puts", type: "ExternalSymbol" });
    try {
      expect(
        (await value(client, "procedure_callers", { procedure: "puts" }))
          .result,
      ).toEqual(["0x401100"]);
      producer.symbols.set("0x403020", {
        name: "puts",
        type: "ImportAddressSymbol",
      });
      const result = await client.execute("procedure_callers", {
        procedure: "puts",
      });
      if (result.ok) throw new Error("Expected an ambiguous import name");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        details: {
          refusal: {
            kind: "ambiguous_selector",
            field: ["procedure"],
            candidates: ["0x403000", "0x403020"],
          },
        },
      });
      expect(projected.recovery).toBeUndefined();
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("marks callees without a function or symbol as partial coverage", async () => {
    const { client, producer } = await fixture();
    producer.symbols.clear();
    const callees = await value(client, "procedure_callees", {
      procedure: "0x401100",
    });
    expect(callees.result).toEqual([]);
    expect(callees.relationshipCoverage).toMatchObject({
      status: "partial",
      limited_directions: ["callees"],
    });
  });

  it.each([
    { operation: "procedure_callers", procedure: "0x403000" },
    { operation: "procedure_callees", procedure: "0x401100" },
  ] as const)(
    "rejects missing symbol rows during $operation",
    async ({ operation, procedure }) => {
      const { client, producer } = await fixture();
      const original = producer.call.bind(producer);
      producer.call = async (name, args) => {
        if (name !== "bn_symbol_list_at") return original(name, args);
        return {
          text: renderBinaryNinjaTable(
            name,
            { address: args.address!, count: 1 },
            [],
          ),
          structured: null,
        };
      };
      try {
        expect(await client.execute(operation, { procedure })).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisProtocolError",
            partialObservation: {
              normalized_result: {
                status: "partial",
                failed_operation: operation,
              },
              raw_result: {
                observations: expect.arrayContaining([
                  expect.objectContaining({ tool: "bn_symbol_list_at" }),
                ]),
              },
            },
          },
        });
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it("combines data references with direct call sites and never claims completeness", async () => {
    const { client } = await fixture();
    const xrefs = await value(client, "xrefs", { address: "0x401100" });
    expect([...(xrefs.result as string[])].sort()).toEqual([
      "0x401001",
      "0x402100",
    ]);
    expect(xrefs.referencesTruncated).toBe(true);
    expect(xrefs.limitations).toContain(BINARY_NINJA_XREF_LIMITATION);
    const data = await value(client, "xrefs", { address: "0x402000" });
    expect(data.result).toEqual([]);
    expect(data.referencesTruncated).toBe(true);
  });

  it("decodes string bytes by type and reads previews Binary Ninja truncated", async () => {
    const { client, producer } = await fixture();
    const wide = {
      address: "0x402010",
      value: "wide",
      string: {
        encoding: "UTF-16LE",
        encoding_status: "inferred",
        byte_length: 8,
        termination: "unknown",
      },
    };
    expect((await value(client, "list_strings")).result).toMatchObject([
      {
        address: "0x402000",
        value: "a|b",
        string: {
          encoding: "ASCII",
          encoding_status: "observed",
          byte_length: 3,
          termination: "unknown",
        },
      },
      wide,
      { address: "0x402200", value: "L".repeat(300) },
    ]);
    expect(
      producer.calls.some(
        ({ name, args }) =>
          name === "bn_memory_read" && args.address === "0x402200",
      ),
    ).toBe(true);
    expect(
      (await value(client, "search_strings", { pattern: "WIDE" })).result,
    ).toMatchObject([wide]);
  });

  it.each([
    { operation: "list_strings", args: {}, malformedHex: "41zz" },
    {
      operation: "search_strings",
      args: { pattern: "A" },
      malformedHex: "41f",
    },
  ] as const)(
    "retains malformed string previews as partial Evidence in $operation",
    async ({ operation, args, malformedHex }) => {
      const { client, producer } = await fixture();
      producer.strings = [
        { address: "0x500000", type: "AsciiString", bytes: Buffer.from("A") },
      ];
      const original = producer.call.bind(producer);
      producer.call = async (name, parameters) => {
        const reply = await original(name, parameters);
        return name === "bn_string_list"
          ? {
              ...reply,
              text: reply.text!.replace(
                "| 41 | false |",
                `| ${malformedHex} | false |`,
              ),
            }
          : reply;
      };
      try {
        expect(await client.execute(operation, args)).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisOutputError",
            partialObservation: {
              normalized_result: {
                status: "partial",
                failed_operation: operation,
              },
              raw_result: {
                observations: expect.arrayContaining([
                  expect.objectContaining({
                    tool: "bn_string_list",
                    result: expect.objectContaining({
                      text: expect.stringContaining(
                        `| ${malformedHex} | false |`,
                      ),
                    }),
                  }),
                ]),
              },
            },
          },
        });
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it("omits multi-byte strings when the view's byte order is unknown", async () => {
    const { client, producer } = await fixture();
    const view = producer.views[0];
    if (view !== undefined) view.architecture = "ppc";
    const strings = await value(client, "list_strings");
    expect(strings.result).toMatchObject([
      { address: "0x402000", value: "a|b" },
      { address: "0x402200", value: "L".repeat(300) },
    ]);
    expect(strings.limitations.join("\n")).toContain("Utf16String");
  });

  it("builds a function dossier with explicit unavailable facets", async () => {
    const { client } = await fixture();
    const dossier = (
      await value(client, "analyze_function", {
        procedure: "main",
      })
    ).result as Record<string, unknown>;
    expect(dossier).toMatchObject({
      procedure: {
        address: "0x401000",
        name: "main",
        signature: "int32_t main()",
      },
      callees: [{ address: "0x401100", name: "helper, with (parens)" }],
      facet_availability: {
        cfg: { available: false },
        references: { available: false },
      },
    });
  });

  it("lists only the admitted document and rejects others", async () => {
    const { client, target } = await fixture();
    expect((await value(client, "list_documents")).result).toEqual([
      target.path,
    ]);
    const other = await client.execute("list_procedures", {
      document: "/elsewhere/other.elf",
    });
    expect(other.ok).toBe(false);
  });

  it("rejects operations outside the read-only profile", async () => {
    const { client, producer } = await fixture();
    const result = await client.execute("set_comment", {});
    expect(result.ok).toBe(false);
    expect(producer.calls).toHaveLength(0);
  });
});

describe("Binary Ninja long strings", () => {
  it.each(["Utf8String", "Utf16String", "Utf32String"])(
    "preserves a leading U+FEFF when listing and searching %s values",
    async (type) => {
      const { client, producer } = await fixture();
      const text = "\uFEFFAB" + "x".repeat(300);
      const bytes =
        type === "Utf32String"
          ? Buffer.alloc(text.length * 4)
          : Buffer.from(text, type === "Utf8String" ? "utf8" : "utf16le");
      if (type === "Utf32String")
        for (let index = 0; index < text.length; index++)
          bytes.writeUInt32LE(text.charCodeAt(index), index * 4);
      producer.strings = [{ address: "0x500000", type, bytes }];
      const expected = [{ address: "0x500000", value: text }];
      try {
        expect((await value(client, "list_strings")).result).toMatchObject(
          expected,
        );
        expect(
          (await value(client, "search_strings", { pattern: "\uFEFFAB" }))
            .result,
        ).toMatchObject(expected);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it.each(["AsciiString", "Utf8String", "Utf16String"])(
    "reads complete %s values across memory-read boundaries",
    async (type) => {
      const { client, producer } = await fixture();
      const text =
        "a".repeat(type === "Utf16String" ? 32767 : 65535) + "éneedle";
      const bytes = Buffer.from(
        text,
        type === "Utf16String"
          ? "utf16le"
          : type === "Utf8String"
            ? "utf8"
            : "latin1",
      );
      producer.strings = [{ address: "0x500000", type, bytes }];
      try {
        const listed = await value(client, "list_strings");
        expect(listed.result).toMatchObject([
          { address: "0x500000", value: text },
        ]);
        expect(
          (await value(client, "search_strings", { pattern: "needle" })).result,
        ).toEqual(listed.result);
        const reads = producer.calls.filter(
          ({ name, args }) =>
            name === "bn_memory_read" &&
            BigInt(String(args.address)) >= 0x500000n,
        );
        expect(reads.map(({ args }) => args.length)).toEqual([
          65536,
          bytes.length - 65536,
          65536,
          bytes.length - 65536,
        ]);
        expect(reads.map(({ args }) => args.address)).toEqual([
          "0x500000",
          "0x510000",
          "0x500000",
          "0x510000",
        ]);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it.each(["list_strings", "search_strings"] as const)(
    "retains both replies if a truncated preview disagrees with memory during %s",
    async (operation) => {
      const { client, producer } = await fixture();
      const bytes = Buffer.alloc(300, 65);
      producer.strings = [{ address: "0x500000", type: "AsciiString", bytes }];
      producer.beforeCall = (name) => {
        if (name === "bn_memory_read" && producer.active === "view_1")
          bytes[0] = 66;
      };
      try {
        expect(
          await client.execute(
            operation,
            operation === "list_strings" ? {} : { pattern: "B" },
          ),
        ).toMatchObject({
          ok: false,
          error: {
            _tag: "AnalysisProtocolError",
            partialObservation: {
              raw_result: {
                observations: [
                  { tool: "bn_string_list" },
                  { tool: "bn_memory_read" },
                ],
              },
            },
          },
        });
      } finally {
        await client.close();
      }
    },
  );

  it.each(["short read", "cancellation"])(
    "rejects a long string on a later-chunk %s and closes cleanly",
    async (failure) => {
      const { client, producer } = await fixture();
      const original = Buffer.from("a".repeat(65536) + "tail");
      producer.strings = [
        { address: "0x500000", type: "AsciiString", bytes: original },
      ];
      const controller = new AbortController();
      producer.beforeCall = (name) => {
        const last = producer.calls.at(-1);
        if (name !== "bn_memory_read" || last?.args.address !== "0x510000")
          return;
        if (failure === "cancellation")
          controller.abort("cancel later string chunk");
        else
          producer.strings = [
            {
              address: "0x500000",
              type: "AsciiString",
              bytes: original.subarray(0, 65536),
            },
          ];
      };
      try {
        expect(
          await client.execute(
            "list_strings",
            {},
            { signal: controller.signal },
          ),
        ).toMatchObject({
          ok: false,
          error: {
            _tag:
              failure === "cancellation"
                ? "AnalysisCancelledError"
                : "AnalysisProtocolError",
          },
        });
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );
});

it("lists and searches a 200,000-character UTF-32 string", async () => {
  const { client, producer } = await fixture();
  const text = "a".repeat(199998) + "😀Z";
  const points = Array.from(text, (character) => character.codePointAt(0)!);
  const bytes = Buffer.alloc(points.length * 4);
  points.forEach((point, index) => bytes.writeUInt32LE(point, index * 4));
  producer.strings = [{ address: "0x500000", type: "Utf32String", bytes }];
  try {
    const listed = await value(client, "list_strings");
    expect(listed.result).toMatchObject([{ address: "0x500000", value: text }]);
    expect(
      (await value(client, "search_strings", { pattern: "😀Z" })).result,
    ).toEqual(listed.result);
  } finally {
    expect((await client.close()).ok).toBe(true);
  }
});

it("rejects missing chunk bytes instead of returning zero-filled string content", async () => {
  const { client, producer } = await fixture();
  producer.strings = [
    {
      address: "0x500000",
      type: "AsciiString",
      bytes: Buffer.from("a".repeat(65536) + "tail"),
    },
  ];
  const originalCall = producer.call.bind(producer);
  producer.call = async (name, args) => {
    const reply = await originalCall(name, args);
    if (name === "bn_memory_read" && args.address === "0x510000")
      return {
        text: null,
        structured: { address: args.address, bytesRead: 4, hex: "74" },
      };
    return reply;
  };
  try {
    const result = await client.execute("list_strings", {});
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  } finally {
    expect((await client.close()).ok).toBe(true);
  }
});

describe("Binary Ninja string capacity", () => {
  it("admits representable strings when the aggregate estimate exceeds the per-string ceiling", async () => {
    const { client, producer } = await fixture();
    const expected = { address: "0x500000", value: "a".repeat(1024) };
    producer.strings = [
      {
        address: expected.address,
        type: "AsciiString",
        bytes: Buffer.from(expected.value),
      },
    ];
    heapCapacity.available = 250000;
    heapCapacity.stringLimit = 16384;
    try {
      expect((await value(client, "list_strings")).result).toMatchObject([
        expected,
      ]);
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("refuses to join code pages that exceed the single-string ceiling", async () => {
    const { client, producer } = await fixture();
    const line = "u".repeat(600);
    producer.functions = [
      { ...producer.functions[0]!, pseudocode: [line, line] },
    ];
    producer.pageSize = 1;
    heapCapacity.stringLimit = 1024;
    try {
      const result = await client.execute("procedure_pseudo_code", {
        procedure: "main",
      });
      if (result.ok) throw new Error("Expected a string length refusal");
      expect(result.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: {
          required_string_code_units: 1201,
          maximum_string_code_units: 1024,
        },
      });
      expect(projectAnalysisError(result.error)).toMatchObject({
        retryable: false,
        details: {
          refusal: {
            kind: "fixed_ceiling",
            operation: "procedure_pseudo_code",
            limit: 1024,
            unit: "UTF-16 code units",
          },
        },
      });
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it("admits string inventories against combined memory use before reading bytes", async () => {
    const { client, producer } = await fixture();
    heapCapacity.available = 250000;
    producer.strings = [
      {
        address: "0x500000",
        type: "AsciiString",
        bytes: Buffer.from("a".repeat(1024)),
      },
    ];
    try {
      expect((await value(client, "list_strings")).result).toHaveLength(1);
      producer.strings.push({
        address: "0x501000",
        type: "AsciiString",
        bytes: Buffer.from("b".repeat(1024)),
      });
      const start = producer.calls.length;
      const refused = await client.execute("list_strings", {});
      expect(refused).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisResourceConstraintError",
          recovery: { measuredExhaustion: true },
          reportedLimits: { available_bytes: 250000 },
        },
      });
      expect(
        producer.calls
          .slice(start)
          .some(
            ({ name, args }) =>
              name === "bn_memory_read" &&
              BigInt(String(args.address)) >= 0x500000n,
          ),
      ).toBe(false);

      producer.pageSize = 1;
      const selectedStart = producer.calls.length;
      expect(
        (await value(client, "list_strings", { address: "0x00501000" })).result,
      ).toMatchObject([{ address: "0x501000", value: "b".repeat(1024) }]);
      expect(
        producer.calls
          .slice(selectedStart)
          .filter(
            ({ name, args }) =>
              name === "bn_memory_read" &&
              BigInt(String(args.address)) >= 0x500000n,
          )
          .map(({ args }) => args.address),
      ).toEqual(["0x501000"]);

      expect(
        (await value(client, "list_strings", { address: "0x501001" })).result,
      ).toEqual([]);
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  });

  it.each([
    {
      length: "0xffffffffffffffff",
      limit: bufferConstants.MAX_LENGTH,
      unit: "bytes",
    },
    { length: "0x401", limit: 1024, unit: "UTF-16 code units" },
  ])(
    "rejects a declared string beyond the $unit ceiling before allocation",
    async ({ length, limit, unit }) => {
      const { client, producer } = await fixture();
      heapCapacity.stringLimit = 1024;
      producer.strings = [
        {
          address: "0x500000",
          type: "AsciiString",
          bytes: Buffer.from("test"),
        },
      ];
      const original = producer.call.bind(producer);
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        return name === "bn_string_list"
          ? {
              ...reply,
              text: reply.text!.replace("| 0x4 |", `| ${length} |`),
            }
          : reply;
      };
      try {
        const result = await client.execute("search_strings", {
          pattern: "test",
        });
        if (result.ok) throw new Error("Expected a declared length refusal");
        expect(projectAnalysisError(result.error)).toMatchObject({
          retryable: false,
          details: {
            refusal: { kind: "fixed_ceiling", limit, unit },
          },
        });
        expect(
          producer.calls.some(
            ({ name, args }) =>
              name === "bn_memory_read" && args.address === "0x500000",
          ),
        ).toBe(false);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );
});

it("reports a failed connection close and retries it", async () => {
  const { client, producer } = await fixture();
  producer.active = "view_2";
  const failure = new Error("connection still open");
  const closeConnection = vi
    .spyOn(producer, "close")
    .mockRejectedValueOnce(failure);
  try {
    await value(client, "list_procedures");
    expect(await client.close()).toMatchObject({
      ok: false,
      error: expect.any(ProviderCleanupError),
    });
    expect(producer.closes).toBe(0);
    expect(producer.active).toBe("view_2");
    producer.active = "view_1";
    expect(await client.close()).toEqual({ ok: true, value: null });
    expect(producer.active).toBe("view_1");
    expect(await client.close()).toEqual({ ok: true, value: null });
    expect(closeConnection).toHaveBeenCalledTimes(2);
    expect(producer.closes).toBe(1);
  } finally {
    closeConnection.mockRestore();
    await client.close();
  }
});

describe("Binary Ninja cancellation and startup retries", () => {
  it.each(["before", "during"])(
    "retains the caller's cancellation cause %s execution",
    async (when) => {
      const { client, producer } = await fixture();
      const controller = new AbortController();
      const reason = { caller: "stop this analysis" };
      if (when === "before") controller.abort(reason);
      else
        producer.beforeCall = (name) => {
          if (name === "bn_function_list") controller.abort(reason);
        };
      try {
        const result = await client.execute(
          "list_procedures",
          {},
          { signal: controller.signal },
        );
        expect(result).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisCancelledError" },
        });
        if (!result.ok) expect(result.error.cause).toBe(reason);
        if (when === "before") expect(producer.calls).toHaveLength(0);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );

  it.each(["timeout", "cancellation"])(
    "keeps the original GUI selection when startup retries after %s",
    async (mode) => {
      const { client, producer } = await fixture();
      producer.active = "view_2";
      const controller = new AbortController();
      const reason = new Error("cancel startup after selection");
      const original = producer.call.bind(producer);
      let failed = false;
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        if (
          !failed &&
          name === "bn_binary_view_set_active" &&
          args.binaryView === "view_1"
        ) {
          failed = true;
          if (mode === "cancellation") {
            controller.abort(reason);
            throw cancelledBy(name, carriedReason(reason));
          }
          throw new AnalysisTimeoutError(name, 1000);
        }
        return reply;
      };
      try {
        expect(
          (
            await client.execute(
              "list_procedures",
              {},
              { signal: controller.signal },
            )
          ).ok,
        ).toBe(false);
        expect(producer.active).toBe("view_1");
        expect((await value(client, "list_procedures")).result).toHaveLength(2);
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
      expect(producer.active).toBe("view_2");
    },
  );
});

describe("Binary Ninja page coverage", () => {
  it.each(["bn_binary_view_list", "bn_function_list"])(
    "rejects incomplete final coverage from %s",
    async (tool) => {
      const { client, producer } = await fixture();
      producer.pageSize = 1;
      const original = producer.call.bind(producer);
      producer.call = async (name, args) => {
        const reply = await original(name, args);
        return name === tool && args.offset === 0
          ? {
              ...reply,
              text: reply
                .text!.replace("nextOffset: 1", "nextOffset: null")
                .replace("truncated: true", "truncated: false"),
            }
          : reply;
      };
      try {
        expect(await client.execute("list_procedures", {})).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisOutputError" },
        });
      } finally {
        expect((await client.close()).ok).toBe(true);
      }
    },
  );
});

it.each(["list_procedures", "health"] as const)(
  "reports cancellation arriving with the final successful reply: %s",
  async (operation) => {
    const { client, producer } = await fixture();
    await value(client, "list_procedures");
    const controller = new AbortController();
    const reason = { caller: "cancel at finalization" };
    const original = producer.call.bind(producer);
    let readInventory = false;
    producer.call = async (name, args) => {
      const reply = await original(name, args);
      if (name === "bn_function_list") readInventory = true;
      if (
        (operation === "list_procedures" &&
          readInventory &&
          name === "bn_binary_view_set_active" &&
          args.binaryView === "view_1") ||
        (operation === "health" && name === "bn_analysis_status")
      )
        controller.abort(reason);
      return reply;
    };
    try {
      const result = await client.execute(
        operation,
        {},
        { signal: controller.signal },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisCancelledError" },
      });
      if (!result.ok) {
        expect(result.error.cause).toBe(reason);
        if (operation === "list_procedures") {
          expect(result.error.partialObservation).toMatchObject({
            normalized_result: {
              status: "partial",
              target_binding: { status: "verified" },
              observations: expect.arrayContaining([
                expect.objectContaining({ tool: "bn_function_list" }),
              ]),
            },
          });
        }
      }
      expect(producer.active).toBe("view_1");
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  },
);

it.each([
  { operation: "procedure_pseudo_code", tool: "bn_function_decompile" },
  { operation: "procedure_assembly", tool: "bn_function_disassembly" },
] as const)(
  "rejects missing rendered lines from $tool",
  async ({ operation, tool }) => {
    const { client, producer } = await fixture();
    const original = producer.call.bind(producer);
    producer.call = async (name, args) => {
      const reply = await original(name, args);
      if (name !== tool) return reply;
      const lines = reply.text!.split("\n");
      const start = lines.findIndex((line) => line.startsWith("````"));
      if (start < 0) throw new Error("Fixture expected a rendered code block");
      lines.splice(start + 1, 1);
      return { ...reply, text: lines.join("\n") };
    };
    try {
      const result = await client.execute(operation, { procedure: "main" });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisProtocolError",
          partialObservation: { normalized_result: { status: "partial" } },
        },
      });
      if (!result.ok)
        expect(result.error.message).toContain("lines for a page count");
    } finally {
      expect((await client.close()).ok).toBe(true);
    }
  },
);
