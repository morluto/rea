import { hash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { verifyPackageUpdate } from "../../../scripts/verify-package-update.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

interface HttpReply {
  readonly status: number | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const httpRequest = (
  registry: URL,
  target: string,
  method: string,
): Promise<HttpReply> =>
  new Promise((resolve, reject) => {
    const pending = request(
      {
        hostname: registry.hostname,
        port: registry.port,
        path: target,
        method,
        timeout: 3_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    pending.on("error", reject);
    pending.on("timeout", () =>
      pending.destroy(new Error("Registry fixture response timed out")),
    );
    pending.end();
  });

const updateFixture = async (archive: string) => {
  const root = await createTestTempDirectory("rea-registry-http-");
  const packageRoot = join(root, "package");
  const tarball = join(root, "release.tgz");
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  await Promise.all([
    writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "rea-agents", version: "6.0.0" }),
    ),
    writeFile(
      join(packageRoot, "dist", "generatedPackageMetadata.js"),
      'export const generated = { version: "6.0.0" };\n',
    ),
    writeFile(tarball, archive),
  ]);
  return {
    prefix: join(root, "prefix"),
    packageRoot,
    tarball,
    workspace: root,
    environment: {},
  };
};

it("settles updated CLI probes together on macOS and stops at the first failure elsewhere", async () => {
  const fixture = await updateFixture("archive");
  const probes: string[] = [];
  let updated = false;
  const verification = verifyPackageUpdate({
    ...fixture,
    commands: {
      async exec(_command, args) {
        if (args[0] === join(fixture.workspace, "verify-update.mjs")) {
          updated = true;
          return {
            stdout: JSON.stringify({
              status: "updated",
              installedVersion: "6.0.0",
              command: ["rea-agents@6.0.0"],
              maintenance: {
                status: "planned",
                scope: { clients: ["codex"], skill: false },
              },
            }),
            stderr: "",
          };
        }
        if (!updated) return { stdout: "0.0.0", stderr: "" };
        if (args[1] === "--version")
          await new Promise<void>((resolve) => setImmediate(resolve));
        probes.push(args[1]!);
        return { stdout: "stale", stderr: "" };
      },
    },
  });
  if (process.platform === "darwin") {
    await expect(verification).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: expect.stringContaining("Updated CLI"),
        }),
        expect.objectContaining({
          message: "Updated executable reported stale",
        }),
      ],
    });
    expect(probes).toEqual(["--help", "--version"]);
  } else {
    await expect(verification).rejects.toThrow(
      "Updated executable reported stale",
    );
    expect(probes).toEqual(["--version"]);
  }
});

const observeRegistry = async (
  archive: string,
  observe: (registry: URL, tarball: string) => Promise<HttpReply>,
  expectedFailure?: Error | RegExp,
): Promise<HttpReply> => {
  const fixture = await updateFixture(archive);
  const finished = new Error("HTTP observation completed");
  let reply: HttpReply | undefined;
  const operation = verifyPackageUpdate({
    ...fixture,
    commands: {
      async exec(_command, _arguments, options) {
        const selected = options?.env?.npm_config_registry;
        if (selected === undefined)
          throw new Error("Verifier did not select its local registry");
        reply = await observe(new URL(selected), fixture.tarball);
        throw finished;
      },
    },
  });
  if (expectedFailure instanceof RegExp)
    await expect(operation).rejects.toThrow(expectedFailure);
  else await expect(operation).rejects.toBe(expectedFailure ?? finished);
  if (reply === undefined)
    throw new Error("Registry response was not observed");
  return reply;
};

const registryRequest = (
  target: string,
  method = "GET",
  upstreamFailure?: Error,
) =>
  observeRegistry(
    "archive",
    (registry) => httpRequest(registry, target, method),
    upstreamFailure,
  );

it("reuses the verified download for retries across multiple hash chunks", async () => {
  const archive = "abc🚀".repeat(160_000);
  const reply = await observeRegistry(archive, async (registry, tarball) => {
    const metadata = await httpRequest(registry, "/rea-agents", "GET");
    expect(JSON.parse(metadata.body) as unknown).toMatchObject({
      versions: {
        "6.0.0": {
          dist: { integrity: `sha512-${hash("sha512", archive, "base64")}` },
        },
      },
    });
    const first = await httpRequest(registry, "/release.tgz", "GET");
    expect(first.body).toBe(archive);
    await writeFile(tarball, "replacement");
    return httpRequest(registry, "/release.tgz", "GET");
  });
  expect(reply.status).toBe(200);
  expect(reply.headers["content-length"]).toBe(
    String(Buffer.byteLength(archive)),
  );
  expect(reply.body).toBe(archive);
});

it("rejects a changed archive before serving the first download", async () => {
  const reply = await observeRegistry(
    "archive",
    async (registry, tarball) => {
      await writeFile(tarball, "changed");
      return httpRequest(registry, "/release.tgz", "GET");
    },
    /Package archive changed during update verification/u,
  );
  expect(reply.status).toBe(500);
});

it.each(["public, max-age=300", "no-store"])(
  "preserves upstream cache policy %s for decoded registry responses",
  async (policy) => {
    const freshness = {
      "cache-control": policy,
      date: "Wed, 21 Oct 2015 07:28:00 GMT",
      age: "42",
      expires: "Wed, 21 Oct 2015 07:33:00 GMT",
      vary: "Accept-Encoding, Accept",
    };
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("decoded", {
        headers: {
          ...freshness,
          "content-encoding": "gzip",
          "content-length": "1234",
          "set-cookie": "fixture=1",
        },
      }),
    );
    onTestFinished(() => upstream.mockRestore());

    const reply = await registryRequest("/dependency");
    expect(reply.body).toBe("decoded");
    expect(reply.headers).toMatchObject(freshness);
    expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(reply.headers["content-length"]).not.toBe("1234");
    expect(reply.headers["set-cookie"]).toBeUndefined();
  },
);

it("keeps failed dependency responses out of the freshness optimization", async () => {
  const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("unavailable", {
      status: 503,
      headers: { "cache-control": "max-age=300" },
    }),
  );
  onTestFinished(() => upstream.mockRestore());
  const reply = await registryRequest("/dependency");
  expect(reply.status).toBe(503);
  expect(reply.headers["cache-control"]).toBeUndefined();
});

it.each([
  ["/unlisted?x=a%20b&x=2", "/unlisted?x=a%20b&x=2"],
  ["http://other.invalid:9999/unlisted?x=%2F", "/unlisted?x=%2F"],
  ["//other.invalid/unlisted?x=1", "//other.invalid/unlisted?x=1"],
  ["//other.invalid/rea-agents?x=1", "//other.invalid/rea-agents?x=1"],
  ["/%40scope%2fpackage?escaped=%252f", "/%40scope%2fpackage?escaped=%252f"],
])(
  "forwards %s to the fixed npm origin with its path and query",
  async (target, path) => {
    const destinations: string[] = [];
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        destinations.push(input instanceof Request ? input.url : String(input));
        return new Response("upstream body", {
          status: 206,
          headers: { "content-type": "application/json" },
        });
      });
    onTestFinished(() => upstream.mockRestore());

    const reply = await registryRequest(target);

    expect(destinations).toEqual([`https://registry.npmjs.org${path}`]);
    expect(reply).toMatchObject({
      status: 206,
      headers: { "content-type": "application/json" },
      body: "upstream body",
    });
  },
);

it.each([
  ["GET", "http://other.invalid/rea-agents", "metadata"],
  ["GET", "/release.tgz", "archive"],
  ["POST", "/unlisted", "{}"],
])("keeps the local %s %s fixture route", async (method, target, body) => {
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response("unexpected upstream request", { status: 502 }),
    );
  onTestFinished(() => upstream.mockRestore());

  const reply = await registryRequest(target, method);

  expect(upstream).not.toHaveBeenCalled();
  expect(reply.status).toBe(200);
  if (body === "metadata")
    expect(JSON.parse(reply.body) as unknown).toMatchObject({
      name: "rea-agents",
      "dist-tags": { latest: "6.0.0" },
      versions: {
        "6.0.0": {
          dist: { integrity: `sha512-${hash("sha512", "archive", "base64")}` },
        },
      },
    });
  else expect(reply.body).toBe(body);
});

it("returns upstream failures as plain text and preserves the original failure", async () => {
  const failure = new Error("fixture <script>marker()</script>");
  const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
  onTestFinished(() => upstream.mockRestore());

  const reply = await registryRequest("/unlisted", "GET", failure);

  expect(reply).toMatchObject({
    status: 500,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
    body: String(failure),
  });
});

it.each([
  ["ECONNRESET", 502, "npm registry connection reset"],
  ["UND_ERR_CONNECT_TIMEOUT", 504, "npm registry connection timed out"],
] as const)(
  "lets npm retry %s without aborting the verifier",
  async (code, status, body) => {
    const failure = new TypeError("fetch failed", {
      cause: Object.assign(new Error("upstream connection failed"), { code }),
    });
    const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
    onTestFinished(() => upstream.mockRestore());

    const reply = await registryRequest("/unlisted");

    expect(upstream).toHaveBeenCalledTimes(1);
    expect(reply).toMatchObject({
      status,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body,
    });
  },
);
