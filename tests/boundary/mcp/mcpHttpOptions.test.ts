import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { processTest } from "../../support/process/processFixture.js";

import {
  parseMcpHttpEndpoint,
  mcpAllowedHostsTextSchema,
} from "../../../src/config/mcpHttpEndpoint.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { normalizeHttpHostname } from "../../../src/domain/httpHostname.js";
import { classifyCliEntrypoint } from "../../../src/cliBuiltinArguments.js";
import { runMcpHttpEntrypoint } from "../../../src/main.js";
import {
  renderMcpHttpHelp,
  validateMcpHttpCommand,
} from "../../../src/main/mcpHttpArguments.js";

const httpCommand = (args: readonly string[]) => {
  const entry = classifyCliEntrypoint(["mcp", ...args], {});
  if (entry.kind !== "mcp-http") throw new Error("Expected an MCP HTTP entry");
  return entry.command;
};

const parseMcpHttpArguments = (args: readonly string[]) =>
  validateMcpHttpCommand(httpCommand(args));

describe("rea mcp --http arguments", () => {
  it("accepts --http with optional host and port in either flag spelling", () => {
    expect(parseMcpHttpArguments(["--http"])).toEqual({ ok: true });
    expect(
      parseMcpHttpArguments(["--http", "--host", "::1", "--port=8080"]),
    ).toEqual({ ok: true, host: "::1", port: 8080 });
    expect(parseMcpHttpArguments(["--port", "0", "--http"])).toEqual({
      ok: true,
      port: 0,
    });
  });

  it("answers help only in flag position and names the rejected argument", () => {
    expect(parseMcpHttpArguments(["--http", "-h"])).toEqual({
      ok: false,
      help: true,
    });
    expect(parseMcpHttpArguments(["--http", "--host", "--help"])).toEqual({
      ok: false,
      help: false,
      message: "Missing value for --host",
    });
    expect(parseMcpHttpArguments(["--http", "add"])).toMatchObject({
      ok: false,
      message: "Unknown mcp --http argument: add",
    });
    for (const port of ["70000", "08", "-1", "http"])
      expect(parseMcpHttpArguments(["--http", `--port=${port}`])).toMatchObject(
        { ok: false, message: expect.stringContaining("Invalid --port") },
      );
    expect(parseMcpHttpArguments(["--http", "--host", " "])).toMatchObject({
      ok: false,
      message: expect.stringContaining("--host must be"),
    });
  });

  it("renders help from the option schema without Incur global options", () => {
    const help = renderMcpHttpHelp();
    expect(help).toContain("rea mcp --http");
    expect(help).toContain("--host");
    expect(help).toContain("--port");
    expect(help).toContain("MCP_PORT");
    expect(help).not.toContain("--filter-output");
  });

  it("combines repeated allowlists before normalization and explicit override", () => {
    const parsed = parseMcpHttpArguments([
      "--http",
      "--allowed-hosts",
      "REA.LAN,bücher.example",
      "--allowed-hosts=rea.lan,[::1]",
      "--allowed-hosts",
      "b.example",
    ]);
    expect(parsed).toEqual({
      ok: true,
      allowedHosts: ["rea.lan", "xn--bcher-kva.example", "[::1]", "b.example"],
    });
    if (!parsed.ok) throw new Error("Expected valid repeated host lists");
    expect(
      parseMcpHttpEndpoint(
        { MCP_ALLOWED_HOSTS: "environment.example" },
        parsed,
      ),
    ).toEqual({
      ok: true,
      value: { host: "127.0.0.1", port: 0, allowedHosts: parsed.allowedHosts },
    });
  });

  it.each([
    "",
    "a.example,",
    "https://a.example",
    "a.example:80",
    "api=example.com",
    "a{b.example",
  ])(
    "rejects invalid earlier allowlist %j instead of discarding it",
    (invalidHosts) => {
      expect(
        parseMcpHttpArguments([
          "--http",
          `--allowed-hosts=${invalidHosts}`,
          "--allowed-hosts=b.example",
        ]),
      ).toMatchObject({
        ok: false,
        help: false,
        message: expect.stringContaining("Invalid --allowed-hosts"),
      });
      expect(
        parseMcpHttpArguments([
          "--http",
          `--allowed-hosts=${invalidHosts}`,
          "--allowed-hosts=b.example",
          "--help",
        ]),
      ).toEqual({ ok: false, help: true });
    },
  );

  it.each(["a=b", 'a"b', "a{b.example", "a;b.example", "a\u200bb.example"])(
    "rejects host %j that no DNS lookup can resolve",
    (invalidHost) => {
      expect(
        parseMcpHttpArguments(["--http", `--host=${invalidHost}`]),
      ).toMatchObject({
        ok: false,
        help: false,
        message: expect.stringContaining("--host must be"),
      });
      expect(parseMcpHttpEndpoint({ MCP_HOST: invalidHost }).ok).toBe(false);
    },
  );

  it("accepts an internationalized host with a contextual ZWNJ joiner", () => {
    const host = "نامه\u200Cای.com";
    expect(normalizeHttpHostname(host)).toBe("xn--mgba3gch31f060k.com");
    expect(parseMcpHttpArguments(["--http", `--host=${host}`])).toEqual({
      ok: true,
      host,
    });
  });

  it("writes help as one newline-terminated stdout block and rejections to stderr", async () => {
    const io = () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCodes: number[] = [];
      return {
        stdout,
        stderr,
        exitCodes,
        writeStdout: (text: string) => void stdout.push(text),
        writeStderr: (text: string) => void stderr.push(text),
        setExitCode: (code: number) => void exitCodes.push(code),
      };
    };
    const help = io();
    await runMcpHttpEntrypoint(httpCommand(["--http", "--help"]), help);
    expect(help.stdout).toEqual([`${renderMcpHttpHelp()}\n`]);
    expect(help.stderr).toEqual([]);
    expect(help.exitCodes).toEqual([0]);
    const rejected = io();
    await runMcpHttpEntrypoint(httpCommand(["--http", "add"]), rejected);
    expect(rejected.stdout).toEqual([]);
    expect(rejected.stderr).toEqual(["Unknown mcp --http argument: add\n"]);
    expect(rejected.exitCodes).toEqual([1]);
  });
});

processTest(
  "keeps a flag-shaped output format with the doctor command without starting HTTP",
  async ({ processes }) => {
    const result = await processes.run(process.execPath, [
      fileURLToPath(new URL("../../../scripts/rea.mjs", import.meta.url)),
      "mcp",
      "--format",
      "--http",
      "doctor",
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Invalid output format: --http",
    });
  },
);

processTest(
  "reports an HTTP option without its mode through the compiled CLI",
  async ({ processes }) => {
    for (const [flag, value] of [
      ["--allowed-hosts", "localhost"],
      ["--port", "8765"],
    ] as const) {
      const result = await processes.run(process.execPath, [
        fileURLToPath(new URL("../../../scripts/rea.mjs", import.meta.url)),
        "mcp",
        flag,
        value,
      ]);
      expect(result).toMatchObject({
        exitCode: 1,
        stdout: "",
        stderr: `${flag} requires --http\n`,
      });
    }
  },
);

processTest(
  "rejects an invalid earlier host list before the compiled CLI opens a listener",
  async ({ processes }) => {
    const child = processes.spawn(process.execPath, [
      fileURLToPath(new URL("../../../scripts/rea.mjs", import.meta.url)),
      "mcp",
      "--http",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--allowed-hosts=https://a.example",
      "--allowed-hosts=b.example",
    ]);
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    const result = await new Promise<{
      listening: boolean;
      code?: number | null;
    }>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.includes("MCP transport listening"))
          resolve({ listening: true });
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ listening: false, code }));
    });
    expect(result, stderr).toEqual({ listening: false, code: 1 });
    expect(stdout).toBe("");
    expect(stderr).toContain("Invalid --allowed-hosts");
    expect(stderr).not.toContain("MCP transport listening");
  },
);

describe("MCP_HOST and MCP_PORT", () => {
  it.each([
    "https://localhost",
    "localhost:3000",
    "user@host",
    "local host",
    "[::1]",
  ])("rejects a malformed listener host %j in both input paths", (host) => {
    expect(parseMcpHttpEndpoint({ MCP_HOST: host })).toMatchObject({
      ok: false,
      error: { settings: [{ setting: "MCP_HOST" }] },
    });
    expect(parseMcpHttpArguments(["--http", "--host", host])).toMatchObject({
      ok: false,
      message: expect.stringContaining("--host"),
    });
  });

  it.each([
    "::1",
    "REA.LAN",
    "bücher.example",
    "0:0:0:0:0:0:0:1",
    "fe80::1%eth0",
  ])("preserves the listener spelling of %j", (host) => {
    expect(parseMcpHttpEndpoint({ MCP_HOST: ` ${host} ` })).toMatchObject({
      ok: true,
      value: { host },
    });
    expect(parseMcpHttpArguments(["--http", "--host", ` ${host} `])).toEqual({
      ok: true,
      host,
    });
  });

  it("defaults to loopback and an ephemeral port", () => {
    expect(parseMcpHttpEndpoint({})).toEqual({
      ok: true,
      value: { host: "127.0.0.1", port: 0 },
    });
  });

  it("reads the environment snapshot and lets explicit values win", () => {
    expect(
      parseMcpHttpEndpoint({ MCP_HOST: "192.0.2.10", MCP_PORT: "8080" }),
    ).toEqual({ ok: true, value: { host: "192.0.2.10", port: 8080 } });
    expect(
      parseMcpHttpEndpoint(
        { MCP_HOST: " ", MCP_PORT: "nope" },
        { host: "::1", port: 1 },
      ),
    ).toEqual({ ok: true, value: { host: "::1", port: 1 } });
  });

  it("rejects malformed values by setting name without echoing them", () => {
    const result = parseMcpHttpEndpoint({ MCP_HOST: " ", MCP_PORT: "65536" });
    if (result.ok) throw new Error("Expected a configuration error");
    expect(result.error.settings.map(({ setting }) => setting)).toEqual([
      "MCP_HOST",
      "MCP_PORT",
    ]);
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      details: {
        settings: expect.arrayContaining([
          expect.objectContaining({
            setting: "MCP_PORT",
            constraint: expect.stringContaining(
              "MCP_PORT must be a decimal integer",
            ),
          }),
        ]),
      },
    });
    expect(JSON.stringify(projected)).not.toContain("65536");
  });
});

describe("MCP_ALLOWED_HOSTS", () => {
  it.each([
    "not a host",
    "127.0.0.1@evil.example",
    "rea.lan/path",
    "rea.lan\\path",
    "rea.lan?query",
    "rea.lan#fragment",
    "rea.lan:80",
    "https://rea.lan",
    "rea.\tlan",
    "rea.%6Can",
  ])(
    "rejects malformed hostname %j at both configuration inputs",
    (invalidHost) => {
      const endpoint = parseMcpHttpEndpoint({
        MCP_HOST: "0.0.0.0",
        MCP_ALLOWED_HOSTS: invalidHost,
      });
      if (endpoint.ok) throw new Error("Expected a configuration refusal");
      expect(endpoint.error.settings.map(({ setting }) => setting)).toEqual([
        "MCP_ALLOWED_HOSTS",
      ]);
      expect(
        parseMcpHttpArguments(["--http", "--allowed-hosts", invalidHost]),
      ).toMatchObject({
        ok: false,
        message: expect.stringContaining("without URL components or ports"),
      });
    },
  );

  it("passes canonical host identities downstream and deduplicates after normalization", () => {
    expect(
      parseMcpHttpEndpoint({
        MCP_ALLOWED_HOSTS:
          "REA.LAN,rea.lan,[0:0:0:0:0:0:0:1],::1,bücher.example",
      }),
    ).toEqual({
      ok: true,
      value: {
        host: "127.0.0.1",
        port: 0,
        allowedHosts: ["rea.lan", "[::1]", "xn--bcher-kva.example"],
      },
    });
  });

  it("parses comma-separated allowlist text and lets an explicit value win", () => {
    expect(
      parseMcpHttpEndpoint({ MCP_ALLOWED_HOSTS: "rea.lan, 10.0.0.5" }),
    ).toEqual({
      ok: true,
      value: {
        host: "127.0.0.1",
        port: 0,
        allowedHosts: ["rea.lan", "10.0.0.5"],
      },
    });
    expect(
      parseMcpHttpEndpoint(
        { MCP_ALLOWED_HOSTS: "env.example" },
        { allowedHosts: mcpAllowedHostsTextSchema.parse("flag.example") },
      ),
    ).toEqual({
      ok: true,
      value: { host: "127.0.0.1", port: 0, allowedHosts: ["flag.example"] },
    });
  });

  it("rejects an empty or blank allowlist by setting name without echoing it", () => {
    for (const text of ["", "  ", "rea.lan,,10.0.0.5"]) {
      const result = parseMcpHttpEndpoint({ MCP_ALLOWED_HOSTS: text });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.settings.map(({ setting }) => setting)).toEqual([
        "MCP_ALLOWED_HOSTS",
      ]);
      expect(JSON.stringify(projectAnalysisError(result.error))).toContain(
        "MCP_ALLOWED_HOSTS",
      );
    }
  });

  it("accepts --allowed-hosts with either flag spelling and rejects empty entries", () => {
    expect(
      parseMcpHttpArguments(["--http", "--allowed-hosts=rea.lan, 10.0.0.5"]),
    ).toEqual({ ok: true, allowedHosts: ["rea.lan", "10.0.0.5"] });
    expect(
      parseMcpHttpArguments(["--http", "--allowed-hosts", "rea.lan"]),
    ).toEqual({ ok: true, allowedHosts: ["rea.lan"] });
    for (const text of ["", " ", "rea.lan,,10.0.0.5"])
      expect(
        parseMcpHttpArguments(["--http", `--allowed-hosts=${text}`]),
      ).toMatchObject({
        ok: false,
        message: expect.stringContaining("--allowed-hosts"),
      });
  });

  it("lists --allowed-hosts and MCP_ALLOWED_HOSTS in the rendered help", () => {
    const help = renderMcpHttpHelp();
    expect(help).toContain("--allowed-hosts");
    expect(help).toContain("MCP_ALLOWED_HOSTS");
  });
});
