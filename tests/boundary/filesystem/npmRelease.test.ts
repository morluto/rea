import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  readNpmRelease,
  stableUpdateVersion,
  waitForNpmRelease,
} from "../../../scripts/ci/npm-release.mjs";
import { requireMatchingNpmRelease } from "../../../scripts/ci/npm-release-state.mjs";
import { createDeferred } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const metadata = (
  version: string,
  integrity: string,
  tags: Record<string, string>,
) => ({
  name: "rea-agents",
  versions: { [version]: { name: "rea-agents", version, dist: { integrity } } },
  "dist-tags": tags,
});

it("verifies a published version missing from the compact package index", async () => {
  const requests: string[] = [];
  const result = await readNpmRelease("6.10.1", async (url) => {
    requests.push(String(url));
    switch (String(url)) {
      case "https://registry.npmjs.org/rea-agents":
        return Response.json(
          metadata("6.9.0", "sha512-old", { latest: "6.9.0" }),
        );
      case "https://registry.npmjs.org/rea-agents/6.10.1":
        return Response.json({
          name: "rea-agents",
          version: "6.10.1",
          dist: { integrity: "sha512-qualified" },
        });
      case "https://registry.npmjs.org/-/package/rea-agents/dist-tags":
        return Response.json({ latest: "6.10.1" });
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  expect(result).toEqual({
    status: "published",
    tag: "latest",
    taggedVersion: "6.10.1",
    stableVersion: "6.10.1",
    integrity: "sha512-qualified",
  });
  expect(requests).toContain("https://registry.npmjs.org/rea-agents/6.10.1");
});

it.each(["index", "exact"] as const)(
  "keeps the lookup deadline after the %s fallback stage",
  async (stage) => {
    const controllers: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    try {
      await expect(
        readNpmRelease("6.10.1", async (url, options) => {
          options?.signal?.throwIfAborted();
          if (String(url).endsWith("/rea-agents")) {
            if (stage === "index")
              controllers[0]?.abort(new Error("lookup deadline reached"));
            return Response.json(
              metadata("6.9.0", "sha512-old", { latest: "6.9.0" }),
            );
          }
          if (String(url).endsWith("/6.10.1")) {
            if (stage === "exact")
              controllers[0]?.abort(new Error("lookup deadline reached"));
            return Response.json({
              name: "rea-agents",
              version: "6.10.1",
              dist: { integrity: "sha512-qualified" },
            });
          }
          return Response.json({ latest: "6.10.1" });
        }),
      ).rejects.toThrow("lookup deadline reached");
    } finally {
      timeout.mockRestore();
    }
  },
);

it.each([
  [
    () => new Response(null, { status: 503 }),
    "npm dist-tag lookup failed: HTTP 503",
  ],
  [() => Response.json({ latest: 42 }), "Invalid npm dist-tags"],
])(
  "refuses to publish when the dist-tag lookup fails: %s",
  async (tagResponse, error) => {
    await expect(
      readNpmRelease("6.10.1", async (url) => {
        switch (new URL(String(url)).pathname) {
          case "/rea-agents":
            return Response.json(
              metadata("6.9.0", "sha512-old", { latest: "6.9.0" }),
            );
          case "/rea-agents/6.10.1":
            return Response.json({
              name: "rea-agents",
              version: "6.10.1",
              dist: { integrity: "sha512-qualified" },
            });
          case "/-/package/rea-agents/dist-tags":
            return tagResponse();
          default:
            throw new Error(`Unexpected request: ${url}`);
        }
      }),
    ).rejects.toThrow(error);
  },
);

it("accepts existing registry bytes only when content and selected channel match", async () => {
  const root = await createTestTempDirectory("rea-npm-release-");
  const tarball = join(root, "package.tgz");
  const archive = "qualified archive";
  await writeFile(tarball, archive);
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const published = await readNpmRelease("6.5.0", async () =>
    Response.json(metadata("6.5.0", integrity, { latest: "6.5.0" })),
  );
  await expect(
    requireMatchingNpmRelease(tarball, "6.5.0", published),
  ).resolves.toBeUndefined();
  expect(stableUpdateVersion("6.5.0", published)).toBe("6.5.0");
  if (published.status !== "published")
    throw new Error("Fixture release is absent");
  await expect(
    requireMatchingNpmRelease(tarball, "6.5.0", {
      ...published,
      integrity: "sha512-wrong",
    }),
  ).rejects.toThrow("npm integrity differs");
  await expect(
    requireMatchingNpmRelease(tarball, "6.5.0", {
      ...published,
      taggedVersion: "6.6.0",
    }),
  ).rejects.toThrow("refusing to change");
});

it("keeps prerelease verification on next and the updater on stable latest", async () => {
  const published = await readNpmRelease("6.6.0-rc.1", async () =>
    Response.json(
      metadata("6.6.0-rc.1", "sha512-candidate", {
        latest: "6.5.0",
        next: "6.6.0-rc.1",
      }),
    ),
  );
  expect(published).toMatchObject({ tag: "next", taggedVersion: "6.6.0-rc.1" });
  expect(stableUpdateVersion("6.6.0-rc.1", published)).toBe("6.5.0");
  if (published.status !== "published")
    throw new Error("Fixture release is absent");
  expect(() =>
    stableUpdateVersion("6.6.0-rc.1", {
      ...published,
      stableVersion: "6.6.0-rc.1",
    }),
  ).toThrow("stable release");
});

it.each([
  ["6.9.0", "6.10.1", "6.10.1"],
  ["6.9.0-rc.1", "6.10.1-rc.1", "6.10.0"],
])(
  "recovers %s after its tag advances to %s",
  async (version, replacement, latest) => {
    const tag = version.includes("-") ? "next" : "latest";
    const published = await readNpmRelease(version, async () =>
      Response.json(
        metadata(version, "sha512-original", { latest, [tag]: replacement }),
      ),
    );
    expect(() => stableUpdateVersion(version, published)).toThrow(
      "release channel",
    );
    expect(
      stableUpdateVersion(version, published, { allowSuperseded: true }),
    ).toBe(latest);
    if (published.status !== "published")
      throw new Error("Fixture release is absent");
    const wrongChannel = tag === "latest" ? "6.11.0-rc.1" : "6.11.0";
    for (const taggedVersion of [null, "6.0.0", "invalid", wrongChannel]) {
      expect(() =>
        stableUpdateVersion(
          version,
          { ...published, taggedVersion },
          { allowSuperseded: true },
        ),
      ).toThrow("release channel");
    }
  },
);

it("distinguishes absence from failed or malformed registry responses", async () => {
  await expect(
    readNpmRelease(
      "6.5.0",
      async () => new Response("missing", { status: 404 }),
    ),
  ).resolves.toEqual({ status: "absent" });
  await expect(
    readNpmRelease("6.5.0", async (url) =>
      String(url).endsWith("/6.5.0")
        ? new Response(null, { status: 404 })
        : Response.json({ name: "rea-agents", versions: {}, "dist-tags": {} }),
    ),
  ).resolves.toEqual({ status: "absent" });
  await expect(
    readNpmRelease(
      "6.5.0",
      async () => new Response("failed", { status: 503 }),
    ),
  ).rejects.toThrow("HTTP 503");
  await expect(
    readNpmRelease("6.5.0", async () => Response.json({})),
  ).rejects.toThrow("Unexpected npm package name");
  await expect(
    readNpmRelease("6.5.0", async () =>
      Response.json(metadata("6.5.0", "", { latest: "6.5.0" })),
    ),
  ).rejects.toThrow("Invalid published npm identity or integrity");
});

it("refuses to report absence when exact-version lookup fails", async () => {
  await expect(
    readNpmRelease(
      "6.5.0",
      async (url) =>
        new Response(null, {
          status: String(url).endsWith("/6.5.0") ? 503 : 404,
        }),
    ),
  ).rejects.toThrow("npm version lookup failed: HTTP 503");
});

it("waits only for confirmed propagation absence and does not retry errors", async () => {
  const published = await readNpmRelease("6.5.0", async () =>
    Response.json(metadata("6.5.0", "sha512-target", { latest: "6.5.0" })),
  );
  let calls = 0;
  const pauses: number[] = [];
  await expect(
    waitForNpmRelease(
      "6.5.0",
      async () => (++calls === 1 ? { status: "absent" } : published),
      async (milliseconds) => {
        pauses.push(milliseconds);
      },
    ),
  ).resolves.toEqual(published);
  expect(calls).toBe(2);
  expect(pauses).toEqual([30_000]);
  let failures = 0;
  await expect(
    waitForNpmRelease(
      "6.5.0",
      async () => {
        failures++;
        throw new Error("unavailable");
      },
      async () => {
        throw new Error("must not retry");
      },
    ),
  ).rejects.toThrow("unavailable");
  expect(failures).toBe(1);
});

it("covers the observed 55-minute publication delay with a finite retry budget", async () => {
  const published = await readNpmRelease("6.5.0", async () =>
    Response.json(metadata("6.5.0", "sha512-target", { latest: "6.5.0" })),
  );
  let waited = 0;
  const pause = async (milliseconds: number) => {
    waited += milliseconds;
  };
  await expect(
    waitForNpmRelease(
      "6.5.0",
      async () => (waited < 55 * 60_000 ? { status: "absent" } : published),
      pause,
    ),
  ).resolves.toEqual(published);
  expect(waited).toBe(55 * 60_000);

  waited = 0;
  await expect(
    waitForNpmRelease("6.5.0", async () => ({ status: "absent" }), pause),
  ).rejects.toThrow("after 151 attempts over 75 minutes");
  expect(waited).toBe(75 * 60_000);
});

it.each([
  {
    name: "array versions",
    value: { name: "rea-agents", versions: [], "dist-tags": {} },
    error: "Invalid npm registry metadata",
  },
  {
    name: "invalid tag facts",
    value: { name: "rea-agents", versions: {}, "dist-tags": { latest: 42 } },
    error: "Invalid npm dist-tags",
  },
  {
    name: "different package",
    value: { name: "other", versions: {}, "dist-tags": {} },
    error: "Unexpected npm package name",
  },
  {
    name: "null registry response",
    value: null,
    error: "Invalid npm registry metadata",
  },
])("does not turn $name into publication absence", async ({ value, error }) => {
  await expect(
    readNpmRelease("6.5.0", async () => Response.json(value)),
  ).rejects.toThrow(error);
});

it("keeps the 75-minute visibility budget and the per-request cap", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const request = vi.fn(async () =>
    Response.json(metadata("6.5.0", "sha512-target", { latest: "6.5.0" })),
  );
  vi.stubGlobal("fetch", request);
  try {
    await expect(waitForNpmRelease("6.5.0")).resolves.toMatchObject({
      status: "published",
    });
    expect(timeout.mock.calls).toEqual([[75 * 60_000], [30_000]]);
    expect(request).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
    timeout.mockRestore();
  }
});

it("interrupts an in-flight registry request at the shared deadline", async () => {
  const deadline = new AbortController();
  const reason = new Error("test deadline");
  const { promise: started, resolve: markStarted } = createDeferred<void>();
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    markStarted();
    const requestSignal = init.signal;
    if (!requestSignal) throw new Error("missing request signal");
    return new Promise<Response>((_resolve, reject) => {
      requestSignal.addEventListener(
        "abort",
        () => reject(requestSignal.reason),
        {
          once: true,
        },
      );
    });
  });
  try {
    const waiting = waitForNpmRelease(
      "6.5.0",
      undefined,
      undefined,
      deadline.signal,
    );
    await Promise.race([started, waiting]);
    deadline.abort(reason);
    await expect(waiting).rejects.toMatchObject({
      message: expect.stringContaining("after 75 minutes"),
      cause: reason,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("interrupts the polling delay without starting another lookup", async () => {
  const deadline = new AbortController();
  const lookup = vi.fn(async () => {
    setImmediate(() => deadline.abort());
    return { status: "absent" } as const;
  });
  await expect(
    waitForNpmRelease("6.5.0", lookup, undefined, deadline.signal),
  ).rejects.toThrow("visibility deadline reached");
  expect(lookup).toHaveBeenCalledExactlyOnceWith("6.5.0", deadline.signal);
});

it.each(["latest", "next", "custom"])(
  "does not declare a version absent when %s still names it",
  async (tag) => {
    await expect(
      readNpmRelease("6.5.0", async (url) =>
        String(url).endsWith("/6.5.0")
          ? new Response(null, { status: 404 })
          : Response.json({
              name: "rea-agents",
              versions: {},
              "dist-tags": { [tag]: "6.5.0" },
            }),
      ),
    ).rejects.toThrow("dist-tag still references");
  },
);
