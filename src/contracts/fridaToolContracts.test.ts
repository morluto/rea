import { describe, expect, it } from "vitest";

import { toolContract } from "./toolContracts.js";
import { isValidFridaRemoteAddress } from "../domain/fridaRemoteAddress.js";
import { resolve } from "node:path";

const script = resolve("script.js");

const session_id = "00000000-0000-4000-8000-000000000001";
const attach = { mode: "attach", pid: 7 };
const spawn = { mode: "spawn", program: "app" };
const inline = { source_kind: "inline", source: "" };
const file = { source_kind: "file", path: script };
const conflictingDevices = { device_id: "local", remote: { address: "host" } };

describe("Frida tool contracts", () => {
  it("requires a single target and at most one device for session start", () => {
    const start = toolContract("start_frida_session").inputSchema;
    for (const input of [attach, spawn])
      expect(start.safeParse(input).success).toBe(true);
    for (const input of [
      { mode: "attach" },
      { ...attach, program: "app" },
      { mode: "spawn" },
      { ...spawn, pid: 7 },
      { ...attach, ...conflictingDevices },
    ])
      expect(start.safeParse(input).success, JSON.stringify(input)).toBe(false);
  });

  it("requires exactly the selected source when loading a script", () => {
    const load = toolContract("load_frida_script").inputSchema;
    for (const input of [inline, file])
      expect(load.safeParse({ session_id, ...input }).success).toBe(true);
    for (const input of [
      { source_kind: "inline" },
      { ...inline, path: script },
      { source_kind: "file" },
    ])
      expect(
        load.safeParse({ session_id, ...input }).success,
        JSON.stringify(input),
      ).toBe(false);
  });

  it("validates target, source and device independently for one-shot instrumentation", () => {
    const instrument = toolContract("instrument_with_frida").inputSchema;
    for (const input of [
      { ...attach, ...inline },
      { ...spawn, ...file },
    ])
      expect(instrument.safeParse(input).success).toBe(true);
    for (const input of [
      { ...attach, ...file, source: "" },
      { ...spawn, source_kind: "inline" },
      { ...spawn, pid: 7, ...inline },
      { mode: "attach", ...inline },
      { ...attach, ...inline, ...conflictingDevices },
    ])
      expect(instrument.safeParse(input).success, JSON.stringify(input)).toBe(
        false,
      );
  });

  it("requires one device for process discovery", () => {
    const list = toolContract("list_frida_processes").inputSchema;
    expect(list.safeParse({ device_id: "local" }).success).toBe(true);
    expect(list.safeParse({}).success).toBe(false);
    expect(list.safeParse(conflictingDevices).success).toBe(false);
  });

  it("declares target authority for every operation that changes instrumentation", () => {
    for (const name of [
      "start_frida_session",
      "load_frida_script",
      "resume_frida_session",
      "unload_frida_script",
      "close_frida_session",
      "instrument_with_frida",
    ] as const) {
      expect(toolContract(name).effects, name).toMatchObject({
        mutatesTarget: true,
        idempotent: false,
      });
    }
  });

  it("accepts Frida host addresses and rejects URL-like or malformed endpoints", () => {
    expect(isValidFridaRemoteAddress("127.0.0.1:27042")).toBe(true);
    expect(isValidFridaRemoteAddress("frida-target.example")).toBe(true);
    expect(isValidFridaRemoteAddress("[::1]:27042")).toBe(true);
    expect(isValidFridaRemoteAddress("tcp://127.0.0.1:27042")).toBe(false);
    expect(isValidFridaRemoteAddress("127.0.0.1:70000")).toBe(false);
    expect(isValidFridaRemoteAddress("127.0.0.1:0")).toBe(false);
    expect(isValidFridaRemoteAddress("127.0.0.1:")).toBe(false);
    expect(isValidFridaRemoteAddress("frida-target/path")).toBe(false);
    expect(isValidFridaRemoteAddress("user@frida-target")).toBe(false);
    for (const value of [" ", "host\n", "host?query", "host#fragment"])
      expect(isValidFridaRemoteAddress(value), value).toBe(false);
  });
});

it("keeps request defaults out of observed Frida policies", () => {
  const start = toolContract("start_frida_session");
  const identity = {
    session_id,
    device_id: "fixture",
    target: "fixture",
    pid: 1,
    mode: "attach",
    state: "detached",
  };
  expect(
    start.inputSchema.parse({
      mode: "attach",
      pid: 1,
      capture_limits: { session_bytes: 12345 },
    }),
  ).toEqual({
    mode: "attach",
    pid: 1,
    capture_limits: { session_bytes: 12345 },
  });
  expect(start.outputSchema.parse(identity)).not.toHaveProperty(
    "capture_limits",
  );
  for (const capture_limits of [
    {},
    { session_bytes: 12345 },
    { session_bytes: -1 },
  ])
    expect(
      start.outputSchema.safeParse({ ...identity, capture_limits }).success,
    ).toBe(false);
  const capture_limits = {
    session_bytes: 12345,
    message_type_bytes: 456,
    message_text_bytes: 789,
    json_nodes: 100,
    json_depth: 10,
  };
  expect(start.outputSchema.parse({ ...identity, capture_limits })).toEqual({
    ...identity,
    capture_limits,
  });
});
