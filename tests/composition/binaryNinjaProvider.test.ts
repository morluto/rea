import { expect, it } from "vitest";
import { EnhancedTools } from "../../src/application/EnhancedTools.js";
import { executeWithNativeSymbolSelection } from "../../src/application/NativeSymbolSelection.js";
import {
  createBinaryNinjaRedactor,
  decodeBinaryNinjaToolResult,
} from "../../src/binaryNinja/BinaryNinjaMcpConnection.js";
import { BinaryNinjaSessionClient } from "../../src/binaryNinja/BinaryNinjaSessionClient.js";
import {
  createBinaryNinjaTarget,
  RecordingBinaryNinjaMcp,
} from "../fixtures/binaryNinjaMcp.js";

const fixture = async () => {
  const { target, bytes } = await createBinaryNinjaTarget();
  const producer = new RecordingBinaryNinjaMcp(target, bytes);
  producer.dataXrefs.set("0x403000", ["0x401107"]);
  const client = new BinaryNinjaSessionClient(
    {
      url: "http://127.0.0.1:24642/mcp",
      headers: {},
      timeoutMs: 1000,
      maxInputBytes: bytes.length,
    },
    target,
    producer,
  );
  return { client, producer };
};

it("keeps data references when a credential overlaps the function lookup error code", async () => {
  const { client, producer } = await fixture();
  const call = producer.call.bind(producer);
  const redact = createBinaryNinjaRedactor(
    new Headers({ Authorization: "Bearer found" }),
  );
  producer.call = async (name, args) =>
    name === "bn_function_info"
      ? decodeBinaryNinjaToolResult(
          name,
          {
            isError: true,
            content: [],
            structuredContent: {
              errorCode: "function_not_found",
              errorMessage: "not found",
            },
          },
          redact,
        )
      : call(name, args);
  try {
    expect(
      await client.execute("xrefs", { address: "0x403000" }),
    ).toMatchObject({
      ok: true,
      value: { result: ["0x401107"] },
    });
    const missing = await producer
      .call("bn_function_info", {})
      .catch((cause: unknown) => cause);
    expect(JSON.stringify(missing)).not.toContain("found");
  } finally {
    await client.close();
  }
});

it("resolves the same import slot for named xrefs and callers across symbol pages", async () => {
  const { client, producer } = await fixture();
  producer.pageSize = 1;
  producer.symbols.set("0x403000", {
    name: "puts",
    fullName: "libc::puts",
    type: "ImportAddressSymbol",
  });
  producer.symbols.set("0x403010", { name: "puts", type: "ExternalSymbol" });
  producer.functions.push({
    ...producer.functions[0]!,
    address: "0x403010",
    name: "puts",
    callers: [],
    callees: [],
  });
  const lookup = (operation: "xrefs" | "procedure_callers", name = "puts") =>
    executeWithNativeSymbolSelection(
      client,
      operation,
      operation === "xrefs" ? { address: name } : { procedure: name },
      (parameters) => client.execute(operation, parameters),
    );
  const find = () =>
    new EnhancedTools(client).executeValidated({
      name: "find_xrefs_to_name",
      input: { name: "puts" },
    });
  try {
    expect(await find()).toMatchObject({
      ok: true,
      value: { status: "resolved", address: "0x403000", xrefs: ["0x401107"] },
    });
    for (const name of ["puts", "libc::puts"]) {
      expect(await lookup("xrefs", name)).toMatchObject({
        ok: true,
        value: { result: ["0x401107"] },
      });
      expect(await lookup("procedure_callers", name)).toMatchObject({
        ok: true,
        value: { result: ["0x401100"] },
      });
    }
    expect(
      await client.execute("list_names", { address: "0x403010" }),
    ).toMatchObject({
      ok: true,
      value: { result: [{ address: "0x403010", value: "puts" }] },
    });
    producer.symbols.set("0x403020", {
      name: "puts",
      type: "ImportAddressSymbol",
    });
    for (const result of [
      await find(),
      await lookup("xrefs"),
      await lookup("procedure_callers"),
    ])
      expect(result).toMatchObject({
        ok: false,
        error: { ambiguousSelector: { candidates: ["0x403000", "0x403020"] } },
      });
  } finally {
    await client.close();
  }
});
