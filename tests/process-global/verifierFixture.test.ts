import { access, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  onceConfirmed,
  VerifierFixture,
  withVerifierFixture,
} from "../../scripts/lib/verifier-fixture.mjs";
import { verifierFailureReasons } from "../../scripts/lib/verifier-cleanup.mjs";

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

it("removes a private root only after every registered cleanup confirms, in order", async () => {
  const fixture = await VerifierFixture.open({ prefix: "rea-fixture-test-" });
  const order: string[] = [];
  try {
    expect((await stat(fixture.path)).mode & 0o077).toBe(0);
    fixture.releaseAfter(async () => {
      order.push("client");
      expect(await exists(fixture.path)).toBe(true);
    });
    fixture.releaseAfter(async () => {
      order.push("transport");
      expect(await exists(fixture.path)).toBe(true);
    });
    await fixture.release();
    expect(order).toEqual(["client", "transport"]);
    expect(fixture.released).toBe(true);
    expect(await exists(fixture.path)).toBe(false);
  } finally {
    await fixture.release().catch(() => undefined);
  }
});

it("retains the root when a cleanup fails and retries only that cleanup", async () => {
  const fixture = await VerifierFixture.open({ prefix: "rea-fixture-test-" });
  await writeFile(join(fixture.path, "evidence"), "retained");
  const clientFailure = new Error("client close failed");
  const order: string[] = [];
  let clientFails = true;
  fixture.releaseAfter(async () => {
    order.push("client");
    if (clientFails) throw clientFailure;
  });
  fixture.releaseAfter(async () => {
    order.push("transport");
  });
  try {
    const failure: unknown = await fixture
      .release()
      .catch((cause: unknown) => cause);
    expect(order).toEqual(["client", "transport"]);
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors as Error[];
    expect(errors[0]).toBe(clientFailure);
    expect(errors[1]?.message).toContain(
      `Retained verifier fixture ${fixture.path}`,
    );
    expect(fixture.released).toBe(false);
    expect(await exists(join(fixture.path, "evidence"))).toBe(true);
    expect((failure as { cleanupLeases?: unknown[] }).cleanupLeases?.[0]).toBe(
      fixture,
    );
    expect(() => fixture.releaseAfter(() => undefined)).toThrow(
      /already being released/u,
    );
    clientFails = false;
    await fixture.release();
    expect(order).toEqual(["client", "transport", "client"]);
    expect(await exists(fixture.path)).toBe(false);
  } finally {
    clientFails = false;
    await fixture.release().catch(() => undefined);
  }
});

it("reports a failed root removal with its path and removes it on retry", async () => {
  const removal = new Error("controlled root removal failure");
  let attempts = 0;
  const fixture = new VerifierFixture({
    path: "/fixture/root",
    close: async () => {
      attempts += 1;
      if (attempts === 1) throw removal;
    },
  });
  const failure: unknown = await fixture
    .release()
    .catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([
    removal,
    new Error("Retained verifier fixture /fixture/root."),
  ]);
  expect(fixture.released).toBe(false);
  await fixture.release();
  expect(fixture.released).toBe(true);
  expect(attempts).toBe(2);
});

it("shares one concurrent release and refuses late registration", async () => {
  let closes = 0;
  const fixture = new VerifierFixture({
    path: "/fixture/root",
    close: async () => {
      closes += 1;
    },
  });
  const first = fixture.release();
  expect(() => fixture.releaseAfter(async () => undefined)).toThrow(
    /already being released/u,
  );
  await Promise.all([first, fixture.release()]);
  expect(closes).toBe(1);
});

it.each(["resource", "root"] as const)(
  "shares a release reentered by %s cleanup and retries its failure",
  async (source) => {
    const failure = new Error("close interrupted");
    let calls = 0;
    let nested: Promise<void> | undefined;
    const interrupt = () => {
      if (++calls === 1) {
        nested = fixture.release();
        throw failure;
      }
    };
    const fixture = new VerifierFixture({
      path: "/fixture/reentrant",
      close: async () => {
        if (source === "root") interrupt();
      },
    });
    if (source === "resource") fixture.releaseAfter(interrupt);
    const first = fixture.release();
    await expect(first).rejects.toMatchObject({
      cleanupLeases: [fixture],
      errors: expect.arrayContaining([failure]),
    });
    expect(nested).toBe(first);
    expect(calls).toBe(1);
    expect(fixture.released).toBe(false);
    await fixture.release();
    expect(calls).toBe(2);
    expect(fixture.released).toBe(true);
  },
);

it("refuses to claim an in-flight or completed removal kept the fixture", async () => {
  const fixture = new VerifierFixture({
    path: "/fixture/removed",
    close: async () => undefined,
  });
  const release = fixture.release();
  await expect(fixture.keep("for review")).rejects.toThrow(/cannot keep/iu);
  await release;
  await expect(fixture.keep("for review")).rejects.toThrow(/cannot keep/iu);
  expect(fixture.released).toBe(true);
});

it("keeps the verification failure and the cleanup failure", async () => {
  const primary = new Error("verification failed");
  const cleanup = new Error("command cleanup failed");
  const fixture = new VerifierFixture({
    path: "/fixture/root",
    close: async () => undefined,
  });
  fixture.releaseAfter(() => Promise.reject(cleanup));
  const failure: unknown = await withVerifierFixture(fixture, () => {
    throw primary;
  }).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).cause).toBe(primary);
  const [first, retained] = (failure as AggregateError).errors as [
    Error,
    AggregateError,
  ];
  expect(first).toBe(primary);
  expect(retained.errors[0]).toBe(cleanup);
  expect(fixture.released).toBe(false);
  expect((failure as { cleanupLeases?: unknown[] }).cleanupLeases?.[0]).toBe(
    fixture,
  );
});

it.each([false, true])(
  "retains a failed verification before cleanup (cleanup failure: %s)",
  async (cleanupFails) => {
    const primary = new Error("ARM assertion failed");
    const cleanup = new Error("command cleanup failed");
    const order: string[] = [];
    const fixture = new VerifierFixture({
      path: "/fixture/arm-proof",
      close: async () => {
        order.push("remove root");
      },
    });
    fixture.releaseAfter(() => {
      order.push("command");
      if (cleanupFails) throw cleanup;
    });
    fixture.releaseAfter(() => {
      order.push("lineage");
    });
    const failure: unknown = await withVerifierFixture(
      fixture,
      () => {
        throw primary;
      },
      {
        retainOnFailure:
          "ARM verification failed; workspace: /fixture/arm-proof",
      },
    ).catch((cause: unknown) => cause);
    expect(order).toEqual(["command", "lineage"]);
    expect(fixture.released).toBe(false);
    if (cleanupFails) {
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).cause).toBe(primary);
      expect((failure as AggregateError).errors[0]).toBe(primary);
      const retained = (failure as AggregateError).errors[1] as AggregateError;
      expect(retained.errors).toContain(cleanup);
    } else {
      expect(failure).toBe(primary);
    }
    expect((failure as { cleanupLeases?: unknown[] }).cleanupLeases).toEqual([
      fixture,
    ]);
  },
);

it("retains a cleanup-only failure after verification succeeds", async () => {
  const cleanup = new Error("command cleanup failed");
  const order: string[] = [];
  let cleanupFails = true;
  const fixture = new VerifierFixture({
    path: "/fixture/arm-proof",
    close: async () => {
      order.push("remove root");
    },
  });
  fixture.releaseAfter(() => {
    order.push("command");
    if (cleanupFails) throw cleanup;
  });
  fixture.releaseAfter(() => {
    order.push("lineage");
  });
  const failure: unknown = await withVerifierFixture(
    fixture,
    () => "verified",
    { retainOnFailure: "ARM verification failed" },
  ).catch((cause: unknown) => cause);
  expect(order).toEqual(["command", "lineage"]);
  expect(fixture.released).toBe(false);
  expect(verifierFailureReasons(failure)).toContain(cleanup.message);
  expect((failure as { cleanupLeases?: unknown[] }).cleanupLeases).toEqual([
    fixture,
  ]);
  cleanupFails = false;
  await fixture.release();
  expect(order).toEqual(["command", "lineage", "command", "remove root"]);
});

it("runs a cleanup shared by two fixtures once it has confirmed", async () => {
  let attempts = 0;
  const closeClient = onceConfirmed(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("client close failed");
  });
  const fixtures = [1, 2].map(
    () =>
      new VerifierFixture({
        path: "/fixture/root",
        close: async () => undefined,
      }),
  );
  for (const fixture of fixtures) fixture.releaseAfter(closeClient);
  await expect(fixtures[0]!.release()).rejects.toBeInstanceOf(AggregateError);
  await fixtures[1]!.release();
  await fixtures[0]!.release();
  expect(attempts).toBe(2);
  expect(fixtures.every((fixture) => fixture.released)).toBe(true);
});

it("allocates a plain temporary directory for child scratch space", async () => {
  const fixture = await VerifierFixture.open({
    prefix: "rea-fixture-scratch-",
    private: false,
  });
  expect(await exists(fixture.path)).toBe(true);
  await fixture.release();
  expect(await exists(fixture.path)).toBe(false);
});

it("keeps a retained root across every release and names why", async () => {
  let closes = 0;
  const fixture = new VerifierFixture({
    path: "/fixture/root",
    close: async () => {
      closes += 1;
    },
  });
  const cause = new Error("cleanup failed");
  const error = fixture.retainedError("Command cleanup is incomplete.", {
    cause,
  });
  expect(error.message).toBe("Command cleanup is incomplete.");
  expect(error.cause).toBe(cause);
  for (const _attempt of [1, 2]) {
    const failure: unknown = await fixture
      .release()
      .catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(
      ((failure as AggregateError).errors as Error[]).map(
        ({ message }) => message,
      ),
    ).toEqual([
      "Command cleanup is incomplete.",
      "Retained verifier fixture /fixture/root because a cleanup that may still use it did not confirm.",
    ]);
  }
  expect(closes).toBe(0);
  expect(fixture.released).toBe(false);
});

it("keeps an artifact directory, owned by the verifier and named on stderr", async () => {
  const parent = await VerifierFixture.open({ prefix: "rea-fixture-test-" });
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const artifacts = await VerifierFixture.keepArtifacts({
      prefix: "rea-client-",
      parent: parent.path,
    });
    expect(artifacts.kept).toBe(true);
    expect(artifacts.path.startsWith(join(parent.path, "rea-client-"))).toBe(
      true,
    );
    expect((await stat(artifacts.path)).mode & 0o077).toBe(0);
    expect(written).toEqual([
      `Keeping verifier artifacts at ${artifacts.path}\n`,
    ]);
  } finally {
    process.stderr.write = write;
    await parent.release();
  }
});

it("keeps a root on request after its cleanups confirm, and names it", async () => {
  let closes = 0;
  const order: string[] = [];
  const fixture = new VerifierFixture({
    path: "/fixture/kept",
    close: async () => {
      closes += 1;
    },
  });
  let failing = true;
  fixture.releaseAfter(() => {
    order.push("client");
    if (failing) throw new Error("client did not close");
  });
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await expect(fixture.keep("kept for review")).rejects.toMatchObject({
      cleanupLeases: [fixture],
    });
    expect(written).toEqual([]);
    failing = false;
    const keeping = fixture.keep("kept for review");
    await expect(fixture.release()).rejects.toThrow(/cannot release/iu);
    await keeping;
    expect(written).toEqual([
      "Keeping verifier fixture /fixture/kept: kept for review\n",
    ]);
  } finally {
    process.stderr.write = write;
  }
  expect(order).toEqual(["client", "client"]);
  expect(closes).toBe(0);
  expect(fixture.released).toBe(false);
  expect(() => fixture.releaseAfter(() => undefined)).toThrow(
    /already being released/u,
  );
});

it("closes early resources now and keeps a failed one for release to retry", async () => {
  let closes = 0;
  const fixture = new VerifierFixture({
    path: "/fixture/early",
    close: async () => {
      closes += 1;
    },
  });
  const calls: string[] = [];
  let clientFails = true;
  const failure: unknown = await fixture
    .closeEarly([
      () => {
        calls.push("client");
        if (clientFails) throw new Error("client did not close");
      },
      () => {
        calls.push("transport");
      },
    ])
    .catch((cause: unknown) => cause);
  expect(calls).toEqual(["client", "transport"]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(
    ((failure as AggregateError).errors as Error[]).map(
      ({ message }) => message,
    ),
  ).toEqual(["client did not close"]);
  await expect(fixture.release()).rejects.toMatchObject({
    cleanupLeases: [fixture],
  });
  expect(closes).toBe(0);
  clientFails = false;
  await fixture.release();
  expect(calls).toEqual(["client", "transport", "client", "client"]);
  expect(closes).toBe(1);
  expect(fixture.released).toBe(true);
});

it.each(["client", "transport", "server"])(
  "finishes every early cleanup once when %s starts fixture release",
  async (trigger) => {
    const order: string[] = [];
    const fixture = new VerifierFixture({
      path: "/fixture/closing",
      close: async () => {
        order.push("root");
      },
    });
    let release: Promise<void> | undefined;
    const names = ["client", "transport", "server"];
    await fixture.closeEarly(
      names.map((name) => () => {
        order.push(name);
        if (name === trigger) release = fixture.release();
      }),
    );
    expect(release).toBeDefined();
    await release;
    expect(order).toEqual([...names, "root"]);
    expect(fixture.released).toBe(true);
  },
);
