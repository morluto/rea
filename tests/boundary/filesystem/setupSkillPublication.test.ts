import { constants as fsConstants } from "node:fs";
import * as filesystem from "node:fs/promises";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  type FileHandle,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { runSetup } from "../../../src/application/Setup.js";
import {
  FakeSetupHost,
  options,
} from "../../../src/application/Setup.fixture.js";
import { SkillFilePublication } from "../../../src/application/SkillFilePublication.js";
import {
  canonicalSkillNeedsInstall,
  installCanonicalSkill,
  MANAGED_SKILL_FILES,
  skillDestinations,
  type SkillInstallFileOperations,
} from "../../../src/application/SetupSkill.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFileWithMode } from "../../fixtures/fileMode.js";

/** The host whose skill locations these tests exercise. */
const testPlatform = process.platform;

/** The shared skill manifest path setup selects for `home`. */
const skillManifest = (home: string): string =>
  join(skillDestinations(home, [], {}, testPlatform)[0]!.path, "SKILL.md");

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, link: vi.fn(original.link) };
});

const skillPublicationOperations: SkillInstallFileOperations = {
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  backup: (source, destination) =>
    copyFile(source, destination, fsConstants.COPYFILE_EXCL),
  prepare: SkillFilePublication.prepare,
};

describe("skill publication ownership", () => {
  it.each([
    { change: "edit", existing: true },
    { change: "replacement", existing: true },
    { change: "mode", existing: true },
    { change: "edit", existing: false },
    { change: "replacement", existing: false },
  ] as const)(
    "preserves a user $change after publication (existing: $existing)",
    async ({ change, existing }) => {
      if (change === "mode" && process.platform === "win32") return;
      const home = await createTestTempDirectory(
        "rea-skill-published-conflict-",
      );
      const manifest = skillManifest(home);
      await mkdir(dirname(manifest), { recursive: true });
      if (existing)
        await writeFileWithMode(manifest, "original instructions\n", 0o640);
      let published: Buffer | undefined;
      const userBytes = Buffer.from("new user instructions\n");
      const result = await installCanonicalSkill(
        home,
        [],
        {},
        process.platform,
        {
          ...skillPublicationOperations,
          prepare: async (...args) => {
            const publication = await SkillFilePublication.prepare(...args);
            if (publication.path === manifest) {
              const publish = publication.publish.bind(publication);
              vi.spyOn(publication, "publish").mockImplementation(async () => {
                await publish();
                published = await readFile(manifest);
                if (change === "replacement") {
                  const replacement = `${manifest}.user`;
                  await writeFile(replacement, userBytes);
                  await rename(replacement, manifest);
                } else if (change === "mode") await chmod(manifest, 0o600);
                else await writeFile(manifest, userBytes);
                throw new Error("post-publication failure");
              });
            }
            return publication;
          },
        },
      );
      if (result.ok) throw new Error("Expected controlled publication failure");
      expect(result.error.stage).toBe("write");
      expect(result.error.reason).toBe("post-publication failure");
      expect(result.error.rollbackFailures).toEqual([
        expect.objectContaining({ path: manifest }),
      ]);
      const expected = change === "mode" ? published : userBytes;
      if (expected === undefined)
        throw new Error("Expected published skill bytes");
      expect(Buffer.compare(await readFile(manifest), expected)).toBe(0);
      if (existing)
        expect(await readFile(`${manifest}.rea.backup`, "utf8")).toBe(
          "original instructions\n",
        );
      else expect(result.error.recoveryBackupPaths).toEqual([]);
      expect(await result.error.retryCleanup()).toEqual([]);
      expect(Buffer.compare(await readFile(manifest), expected)).toBe(0);
    },
  );

  it("preserves a concurrently created first-install destination", async () => {
    const home = await createTestTempDirectory(
      "rea-skill-first-install-conflict-",
    );
    const manifest = skillManifest(home);
    const result = await installCanonicalSkill(home, [], {}, process.platform, {
      ...skillPublicationOperations,
      prepare: async (...args) => {
        const publication = await SkillFilePublication.prepare(...args);
        if (publication.path === manifest)
          await writeFile(manifest, "concurrent user file\n", { flag: "wx" });
        return publication;
      },
    });
    if (result.ok) throw new Error("Expected destination conflict");
    expect(result.error.reason).toContain(
      "Skill destination appeared or changed during installation",
    );
    expect(result.error.remediation).toContain(
      "Stop concurrent setup activity",
    );
    expect(result.error.remediation).not.toContain("Check permissions");
    expect(result.error.rollbackFailures).toEqual([]);
    expect(await readFile(manifest, "utf8")).toBe("concurrent user file\n");
    expect((await readdir(dirname(manifest))).sort()).toEqual([
      "SKILL.md",
      "references",
    ]);
  });

  it("reports a destination changed before readback without overwriting it", async () => {
    const home = await createTestTempDirectory("rea-skill-readback-conflict-");
    const manifest = skillManifest(home);
    const result = await installCanonicalSkill(home, [], {}, process.platform, {
      ...skillPublicationOperations,
      prepare: async (...args) => {
        const publication = await SkillFilePublication.prepare(...args);
        if (publication.path === manifest) {
          const publish = publication.publish.bind(publication);
          vi.spyOn(publication, "publish").mockImplementation(async () => {
            await publish();
            await writeFile(manifest, "concurrent edit\n");
          });
        }
        return publication;
      },
    });
    if (result.ok) throw new Error("Expected destination conflict");
    expect(result.error.stage).toBe("readback");
    expect(result.error.remediation).toContain(
      "Stop concurrent setup activity",
    );
    expect(await readFile(manifest, "utf8")).toBe("concurrent edit\n");
    expect(result.error.rollbackFailures).toContainEqual(
      expect.objectContaining({ path: manifest }),
    );
  });
});

it("preserves a destination created immediately before exclusive publication", async () => {
  const home = await createTestTempDirectory("rea-skill-link-conflict-");
  const manifest = skillManifest(home);
  const originalLink = (
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  ).link;
  const link = vi
    .mocked(filesystem.link)
    .mockImplementation(async (from, to) => {
      if (to === manifest)
        await writeFile(manifest, "concurrent user file\n", { flag: "wx" });
      await originalLink(from, to);
    });
  try {
    const result = await installCanonicalSkill(home, [], {}, process.platform);
    if (result.ok) throw new Error("Expected destination conflict");
    expect(link).toHaveBeenCalled();
    expect(result.error.reason).toContain(
      "Skill destination appeared or changed",
    );
    expect(result.error.remediation).toContain(
      "Stop concurrent setup activity",
    );
    expect(result.error.rollbackFailures).toEqual([]);
    expect(await readFile(manifest, "utf8")).toBe("concurrent user file\n");
  } finally {
    link.mockRestore();
  }
});

it.each([
  { label: "empty", bytes: Buffer.alloc(0), edit: "" },
  { label: "binary", bytes: Buffer.from([0xff, 0xfe, 0x61, 0x00]), edit: "" },
  {
    label: "BOM",
    bytes: Buffer.from("\ufefforiginal BOM instructions\r\n"),
    edit: "",
  },
  {
    label: "concurrent append",
    bytes: Buffer.from("original user instructions\n"),
    edit: "added by another editor\n",
  },
])(
  "checks restoration bytes, mode and recovery after ambiguous $label readback",
  async ({ bytes, edit }) => {
    const home = await createTestTempDirectory("rea-skill-readback-recovery-");
    const manifest = skillManifest(home);
    await mkdir(dirname(manifest), { recursive: true });
    await writeFileWithMode(manifest, bytes, 0o640);
    let edited = false;
    const result = await installCanonicalSkill(home, [], {}, process.platform, {
      ...skillPublicationOperations,
      prepare: async (...args) => {
        const publication = await SkillFilePublication.prepare(...args);
        if (publication.path !== manifest) return publication;
        vi.spyOn(publication, "assertCurrent").mockRejectedValueOnce(
          new Error("readback unavailable"),
        );
        if (edit === "") return publication;
        const restore = publication.restore.bind(publication);
        vi.spyOn(publication, "restore").mockImplementationOnce(async () => {
          const probe = await filesystem.open(manifest);
          const prototype = Object.getPrototypeOf(probe) as Pick<
            FileHandle,
            "read"
          >;
          await probe.close();
          const native = prototype.read;
          const read = vi
            .spyOn(prototype, "read")
            .mockImplementation(async function (this: FileHandle, ...args) {
              const observed = await native.apply(this, args);
              if (
                !edited &&
                Buffer.isBuffer(observed.buffer) &&
                observed.buffer.subarray(0, observed.bytesRead).equals(bytes)
              ) {
                await appendFile(manifest, edit);
                edited = true;
              }
              return observed;
            });
          try {
            await restore();
          } finally {
            read.mockRestore();
          }
        });
        return publication;
      },
    });
    if (result.ok) throw new Error("Expected readback failure");
    expect(result.error.stage).toBe("readback");
    expect(result.error.reason).toBe("readback unavailable");
    expect(edited).toBe(edit !== "");
    expect(
      (await readFile(manifest)).equals(
        Buffer.concat([bytes, Buffer.from(edit)]),
      ),
    ).toBe(true);
    expect((await readFile(`${manifest}.rea.backup`)).equals(bytes)).toBe(true);
    if (process.platform !== "win32")
      expect((await stat(manifest)).mode & 0o777).toBe(0o640);
    const { rollbackFailures } = result.error;
    const others = rollbackFailures.filter(({ path }) => path !== manifest);
    expect(others).toHaveLength(MANAGED_SKILL_FILES.length - 1);
    expect(
      others.every(({ reason }) =>
        reason.includes("First-install skill recovery"),
      ),
    ).toBe(true);
    expect(rollbackFailures.some(({ path }) => path === manifest)).toBe(edited);
    expect(await result.error.retryCleanup()).toEqual([]);
  },
);

describe("skill publication recovery", () => {
  it("retains a first-install publication after failed verification", async () => {
    const home = await createTestTempDirectory(
      "rea-skill-first-install-readback-",
    );
    const manifest = skillManifest(home);
    const result = await installCanonicalSkill(home, [], {}, process.platform, {
      ...skillPublicationOperations,
      prepare: async (...args) => {
        const publication = await SkillFilePublication.prepare(...args);
        if (publication.path === manifest)
          vi.spyOn(publication, "assertCurrent").mockRejectedValueOnce(
            new Error("readback unavailable"),
          );
        return publication;
      },
    });
    if (result.ok) throw new Error("Expected readback failure");
    expect(result.error.rollbackFailures).toHaveLength(
      MANAGED_SKILL_FILES.length,
    );
    expect(
      result.error.rollbackFailures.every(({ reason }) =>
        reason.includes("manual removal"),
      ),
    ).toBe(true);
    expect(await canonicalSkillNeedsInstall(home, [], {}, testPlatform)).toBe(
      false,
    );
    expect(
      (await readdir(dirname(manifest))).some((name) =>
        name.startsWith(".rea-skill-"),
      ),
    ).toBe(false);
  });

  it.each([false, true])(
    "retains exact staging cleanup for retry (scope: %s)",
    async (scoped) => {
      const resources = scoped ? new ArtifactResourceScope() : undefined;
      const home = await createTestTempDirectory("rea-skill-cleanup-retry-");
      const manifest = skillManifest(home);
      let closeAttempts = 0;
      const result = await installCanonicalSkill(
        home,
        [],
        {},
        process.platform,
        {
          ...skillPublicationOperations,
          prepare: async (...args) => {
            const publication = await SkillFilePublication.prepare(...args);
            if (publication.path === manifest) {
              const close = publication.lease.release.bind(publication.lease);
              vi.spyOn(publication.lease, "release").mockImplementation(
                async () => {
                  if (++closeAttempts <= 2)
                    throw new Error("staging close denied");
                  await close();
                },
              );
            }
            return publication;
          },
        },
        resources,
      );
      if (result.ok) throw new Error("Expected cleanup failure");
      expect(result.error.reason).toContain("cleanup incomplete");
      expect(result.error).toMatchObject({ completed: true });
      expect(result.error.message).toContain("installed and verified");
      expect(result.error.message).not.toContain("Rollback");
      expect(result.error.remediation).toContain("staging cleanup");
      expect(result.error.rollbackFailures).toEqual([
        {
          path: expect.stringContaining(".rea-skill-"),
          reason: "staging close denied",
        },
      ]);
      expect(await canonicalSkillNeedsInstall(home, [], {}, testPlatform)).toBe(
        false,
      );
      expect(resources?.hasPending).toBe(scoped ? true : undefined);
      if (resources !== undefined) {
        await resources.retryCleanup();
        expect(resources.hasPending).toBe(false);
      } else expect(await result.error.retryCleanup()).toEqual([]);
      expect(closeAttempts).toBe(3);
      expect(
        (await readdir(dirname(manifest))).some((name) =>
          name.startsWith(".rea-skill-"),
        ),
      ).toBe(false);
    },
  );
});

describe("skill staging preparation", () => {
  it("retains the primary failure and staging owner when preparation cleanup fails", async () => {
    const home = await createTestTempDirectory("rea-skill-prepare-cleanup-");
    const manifest = skillManifest(home);
    await mkdir(dirname(manifest), { recursive: true });
    await writeFile(manifest, "original instructions\n");
    const ready = vi
      .spyOn(OwnedStagedOutput.prototype, "assertReadyForPublication")
      .mockRejectedValueOnce(new Error("staging verification denied"));
    const close = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockRejectedValueOnce(new Error("staging cleanup denied"))
      .mockRejectedValueOnce(new Error("staging cleanup still denied"));
    try {
      const result = await installCanonicalSkill(home, [], {}, testPlatform);
      if (result.ok) throw new Error("Expected preparation failure");
      expect(result.error.reason).toContain("staging verification denied");
      expect(result.error.reason).toContain("staging cleanup denied");
      expect(result.error.rollbackFailures).toEqual([
        {
          path: expect.stringContaining(".rea-skill-"),
          reason: "staging cleanup still denied",
        },
      ]);
      expect(await readFile(manifest, "utf8")).toBe("original instructions\n");
      expect(await result.error.retryCleanup()).toEqual([]);
      expect(close).toHaveBeenCalledTimes(3);
      expect(
        (await readdir(dirname(manifest))).some((name) =>
          name.startsWith(".rea-skill-"),
        ),
      ).toBe(false);
    } finally {
      ready.mockRestore();
      close.mockRestore();
    }
  });
});

it.each([false, true])(
  "reports verified multi-file publication after transient cleanup succeeds (scope: %s)",
  async (scoped) => {
    const home = await createTestTempDirectory("rea-skill-transient-cleanup-");
    const manifest = skillManifest(home);
    const resources = scoped ? new ArtifactResourceScope() : undefined;
    let attempts = 0;
    const result = await installCanonicalSkill(
      home,
      [],
      {},
      process.platform,
      {
        ...skillPublicationOperations,
        prepare: async (...args) => {
          const publication = await SkillFilePublication.prepare(...args);
          if (publication.path === manifest) {
            const release = publication.lease.release.bind(publication.lease);
            vi.spyOn(publication.lease, "release").mockImplementation(
              async () => {
                if (++attempts === 1)
                  throw new Error("transient staging close failure");
                await release();
              },
            );
          }
          return publication;
        },
      },
      resources,
    );
    expect(result).toEqual({ ok: true, value: "installed" });
    expect(attempts).toBe(2);
    expect(await canonicalSkillNeedsInstall(home, [], {}, testPlatform)).toBe(
      false,
    );
    expect(resources?.hasPending).toBe(scoped ? false : undefined);
  },
);

it("preserves a readback failure with mixed rollback and retryable cleanup failures", async () => {
  const home = await createTestTempDirectory("rea-skill-mixed-finalization-");
  const manifest = skillManifest(home);
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, "original skill\n");
  let attempts = 0;
  const result = await installCanonicalSkill(home, [], {}, process.platform, {
    ...skillPublicationOperations,
    prepare: async (...args) => {
      const publication = await SkillFilePublication.prepare(...args);
      if (publication.path === manifest) {
        vi.spyOn(publication, "assertCurrent").mockRejectedValueOnce(
          new Error("selected readback failed"),
        );
        const release = publication.lease.release.bind(publication.lease);
        vi.spyOn(publication.lease, "release").mockImplementation(async () => {
          if (++attempts <= 1) throw new Error("staging cleanup failed");
          await release();
        });
      }
      return publication;
    },
  });
  if (result.ok) throw new Error("Expected readback failure");
  expect(result.error).toMatchObject({
    completed: false,
    stage: "readback",
    reason: "selected readback failed",
  });
  expect(result.error.rollbackFailures).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        reason: expect.stringContaining("manual removal"),
      }),
      expect.objectContaining({ reason: "staging cleanup failed" }),
    ]),
  );
  expect(await readFile(manifest, "utf8")).toBe("original skill\n");
  expect(await result.error.retryCleanup()).toEqual([]);
});

it.each(["settled", "unresolved", "hopper-failed"] as const)(
  "finalizes verified skill installation with %s cleanup and independent outcomes",
  async (scenario) => {
    const home = await createTestTempDirectory("rea-skill-final-host-close-");
    const manifest = skillManifest(home);
    const resources = new ArtifactResourceScope();
    const host = Object.assign(new FakeSetupHost(), {
      close: async () => {
        await resources.close();
        return undefined;
      },
    });
    if (scenario === "hopper-failed") host.hopperInstallSucceeds = false;
    else host.hopper = "/Applications/Hopper";
    let attempts = 0;
    let blocked = scenario === "unresolved";
    host.installSkill = () =>
      installCanonicalSkill(
        home,
        [],
        {},
        process.platform,
        {
          ...skillPublicationOperations,
          prepare: async (...args) => {
            const publication = await SkillFilePublication.prepare(...args);
            if (publication.path === manifest) {
              const release = publication.lease.release.bind(publication.lease);
              vi.spyOn(publication.lease, "release").mockImplementation(
                async () => {
                  if (++attempts <= 2 || blocked)
                    throw new Error("temporary staging close failure");
                  await release();
                },
              );
            }
            return publication;
          },
        },
        resources,
      );
    const progress: string[] = [];
    const result = await runSetup(
      {
        ...options(true, scenario === "hopper-failed"),
        clientIds: [],
        installSkill: true,
        onProgress: (event) => {
          if (event.actionId === "install_skill") progress.push(event.state);
        },
      },
      host,
    );
    expect(attempts).toBe(3);
    expect(await canonicalSkillNeedsInstall(home, [], {}, testPlatform)).toBe(
      false,
    );
    expect(result.appliedActions).toContain("installed_skill");
    if (scenario === "unresolved") {
      expect(result).toMatchObject({
        status: "needs_human",
        code: "skill_install_failed",
        cleanup: { resources: [expect.stringContaining(".rea-skill-")] },
      });
      expect(result.remediation).toContain("staging cleanup");
      expect(resources.hasPending).toBe(true);
      expect(progress).toEqual(["started", "warning"]);
      blocked = false;
      await resources.retryCleanup();
      expect(resources.hasPending).toBe(false);
    } else {
      expect(resources.hasPending).toBe(false);
      expect(progress).toEqual(["started", "warning", "completed"]);
      if (scenario === "settled") {
        expect(result.status).toBe("ready");
        expect(result.code).toBeUndefined();
        expect(result.remediation).toBeUndefined();
      } else {
        expect(result).toMatchObject({
          status: "needs_human",
          code: "download_failed",
          remediation: "Download failed.",
        });
      }
    }
  },
);
