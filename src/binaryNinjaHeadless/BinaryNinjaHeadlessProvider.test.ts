import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { parseConfig } from "../config/parseConfig.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { rawLoadAtEntry } from "../domain/rawBinary.fixture.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { BinaryNinjaHeadlessInstallationHost } from "./BinaryNinjaHeadlessInstallation.js";
import { BinaryNinjaHeadlessProvider } from "./BinaryNinjaHeadlessProvider.js";
import {
  BINARY_NINJA_HEADLESS_OPERATIONS,
  BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
} from "./BinaryNinjaHeadlessProviderCapabilities.js";

const config = (environment: Record<string, string> = {}) => {
  const parsed = parseConfig(environment);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

const host = (
  platform: NodeJS.Platform,
  files: readonly string[],
  directories: readonly string[],
): BinaryNinjaHeadlessInstallationHost => ({
  platform,
  programFiles: "C:\\Program Files",
  probe: (path, component) =>
    (component === "directory" ? directories : files).includes(path)
      ? "present"
      : "missing",
});

const peTarget: BinaryTarget = {
  path: "C:\\samples\\where.exe",
  sha256: "f".repeat(64),
  kind: "executable",
  format: "pe",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
  executableRole: "application",
  managed: false,
};

describe("Binary Ninja headless availability", () => {
  it("reports not_configured on a host without a vendor default location", () => {
    const provider = new BinaryNinjaHeadlessProvider(
      config(),
      {},
      {
        platform: "linux",
        installationHost: host("linux", [], []),
      },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "not_configured",
      reason: expect.stringContaining("BINARY_NINJA_INSTALL_DIR"),
      diagnostics: { install_dir: null, engine_probed: false },
    });
  });

  it.each(["BINARY_NINJA_INSTALL_DIR", "REA_BINARY_NINJA_PYTHON"])(
    "keeps a rejected %s isolated without probing a default installation",
    async (setting) => {
      const environment = {
        [setting]: "relative",
        REA_MCP_TOOL_FAMILIES: "pcap",
      };
      const parsed = config(environment);
      expect(parsed.mcpToolFamilies).toEqual(["pcap"]);
      const provider = new BinaryNinjaHeadlessProvider(parsed, environment, {
        platform: "win32",
        installationHost: {
          platform: "win32",
          probe: () => {
            throw new Error("Unexpected installation probe");
          },
        },
      });
      expect(provider.inspectAvailability()).toMatchObject({
        status: "unavailable",
        code: "open_options_invalid",
        remediation: expect.stringContaining(setting),
        diagnostics: { requires_explicit_selection: true },
      });
      expect(await provider.resolveAnalysisProfile(peTarget)).toMatchObject({
        ok: false,
        error: { diagnostics: { availability_code: "open_options_invalid" } },
      });
      const client = provider.createClient(peTarget);
      try {
        expect(await client.execute("list_procedures", {})).toMatchObject({
          ok: false,
        });
      } finally {
        await client.close();
      }
    },
  );

  it("probes the Windows vendor default without reading PATH", () => {
    const installDir = win32.join(
      "C:\\Program Files",
      "Vector35",
      "BinaryNinja",
    );
    const api = win32.join(installDir, "python", "binaryninja", "__init__.py");
    const python = win32.join(installDir, "plugins", "python", "python.exe");
    const provider = new BinaryNinjaHeadlessProvider(
      config(),
      {},
      {
        platform: "win32",
        installationHost: host("win32", [api, python], [installDir]),
      },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        install_dir: installDir,
        install_dir_source: "default",
        python_path: python,
        python_source: "bundled",
        engine_probed: false,
      },
    });
  });

  it("never substitutes the bundled interpreter for an explicit Windows selection", () => {
    const installDir = "C:\\Program Files\\Vector35\\BinaryNinja";
    const pythonPath = "D:\\Python\\python.exe";
    const api = win32.join(installDir, "python", "binaryninja", "__init__.py");
    const bundled = win32.join(installDir, "plugins", "python", "python.exe");
    const provider = new BinaryNinjaHeadlessProvider(
      { ...config(), binaryNinjaPythonPath: pythonPath },
      {},
      {
        platform: "win32",
        installationHost: host("win32", [api, bundled], [installDir]),
      },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "executable_missing",
      diagnostics: {
        python_path: pythonPath,
        python_source: "setting",
        component: "python",
      },
    });
  });

  it("reports the default macOS API separately from a missing interpreter", () => {
    const installDir = "/Applications/Binary Ninja.app/Contents/Resources";
    const api = posix.join(installDir, "python", "binaryninja", "__init__.py");
    const provider = new BinaryNinjaHeadlessProvider(
      config(),
      {},
      {
        platform: "darwin",
        installationHost: host("darwin", [api], [installDir]),
      },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "executable_missing",
      diagnostics: {
        api_dir: `${installDir}/python`,
        install_dir_source: "default",
        python_path: null,
        engine_probed: false,
      },
    });
  });

  it.skipIf(process.platform === "win32")(
    "requires an executable interpreter and checks availability again after a repair",
    async () => {
      const root = await createTestTempDirectory("rea-bn-install-");
      const api = join(root, "python", "binaryninja");
      const python = join(root, "selected-interpreter");
      await mkdir(api, { recursive: true });
      await writeFile(join(api, "__init__.py"), "");
      await writeFile(python, "", { mode: 0o600 });
      const provider = new BinaryNinjaHeadlessProvider(
        config({
          BINARY_NINJA_INSTALL_DIR: root,
          REA_BINARY_NINJA_PYTHON: python,
        }),
        {},
        { platform: process.platform },
      );
      expect(provider.inspectAvailability()).toMatchObject({
        status: "unavailable",
        code: "runtime_unavailable",
        remediation: expect.stringContaining("REA_BINARY_NINJA_PYTHON"),
        diagnostics: {
          python_path: python,
          python_source: "setting",
          system_code: "EACCES",
          engine_probed: false,
        },
      });
      await chmod(python, 0o700);
      expect(provider.inspectAvailability()).toMatchObject({
        status: "available",
        diagnostics: { python_path: python, engine_probed: false },
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the selected POSIX path through a symlink and parent traversal",
    async () => {
      const root = await createTestTempDirectory("rea-bn-selection-");
      const nested = join(root, "actual", "child");
      const api = join(root, "actual", "python", "binaryninja");
      await mkdir(nested, { recursive: true });
      await mkdir(api, { recursive: true });
      await writeFile(join(api, "__init__.py"), "");
      await symlink(nested, join(root, "link"));
      const installDir = `${root}/link/..`;
      const provider = new BinaryNinjaHeadlessProvider(
        config({
          BINARY_NINJA_INSTALL_DIR: installDir,
          REA_BINARY_NINJA_PYTHON: process.execPath,
        }),
        {},
        { platform: process.platform },
      );
      expect(provider.inspectAvailability()).toMatchObject({
        status: "available",
        diagnostics: {
          install_dir: installDir,
          api_dir: `${installDir}/python`,
          engine_probed: false,
        },
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports an uninspectable installation separately from a missing API",
    async () => {
      const root = await createTestTempDirectory("rea-bn-loop-");
      const link = join(root, "loop");
      await symlink(link, link);
      const provider = new BinaryNinjaHeadlessProvider(
        config({ BINARY_NINJA_INSTALL_DIR: link }),
        {},
        { platform: process.platform },
      );
      expect(provider.inspectAvailability()).toMatchObject({
        status: "unavailable",
        code: "runtime_unavailable",
        diagnostics: {
          install_dir: link,
          system_code: "ELOOP",
          engine_probed: false,
        },
      });
    },
  );

  it("requires the Python API package below the selected installation", () => {
    const installDir = "/opt/binaryninja";
    const provider = new BinaryNinjaHeadlessProvider(
      config({ BINARY_NINJA_INSTALL_DIR: installDir }),
      {},
      { platform: "linux", installationHost: host("linux", [], [installDir]) },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "runtime_missing",
      reason: expect.stringContaining("python/binaryninja"),
    });
  });

  it("requires an explicit interpreter where none is bundled", () => {
    const installDir = "/opt/binaryninja";
    const api = posix.join(installDir, "python", "binaryninja", "__init__.py");
    const provider = new BinaryNinjaHeadlessProvider(
      config({ BINARY_NINJA_INSTALL_DIR: installDir }),
      {},
      {
        platform: "linux",
        installationHost: host("linux", [api], [installDir]),
      },
    );
    expect(provider.inspectAvailability()).toMatchObject({
      status: "unavailable",
      code: "executable_missing",
      reason: expect.stringContaining("REA_BINARY_NINJA_PYTHON"),
    });
    const configured = new BinaryNinjaHeadlessProvider(
      config({
        BINARY_NINJA_INSTALL_DIR: installDir,
        REA_BINARY_NINJA_PYTHON: "/usr/bin/python3",
      }),
      {},
      {
        platform: "linux",
        installationHost: host(
          "linux",
          [api, "/usr/bin/python3"],
          [installDir],
        ),
      },
    );
    expect(configured.inspectAvailability()).toMatchObject({
      status: "available",
      diagnostics: {
        python_path: "/usr/bin/python3",
        python_source: "setting",
      },
    });
  });

  it("advertises live, read-only, process-launching capabilities", () => {
    const provider = new BinaryNinjaHeadlessProvider(
      config(),
      {},
      {
        platform: "linux",
        installationHost: host("linux", [], []),
      },
    );
    const capabilities = provider.capabilities();
    expect(capabilities.map(({ operation }) => operation)).toEqual([
      ...BINARY_NINJA_HEADLESS_OPERATIONS,
    ]);
    for (const capability of capabilities)
      expect(capability).toMatchObject({
        provider: BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
        available: true,
        cachePolicy: "live",
        effects: {
          mutatesArtifact: false,
          launchesProcess: true,
          mayShowUi: false,
          mayAccessNetwork: false,
        },
      });
  });
});

describe("Binary Ninja headless target support", () => {
  const provider = new BinaryNinjaHeadlessProvider(
    config(),
    {},
    {
      platform: "linux",
      installationHost: host("linux", [], []),
    },
  );

  it("admits native PE, ELF and thin Mach-O executables", () => {
    expect(provider.inspectTargetSupport(peTarget)).toMatchObject({
      status: "supported",
    });
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/a.out",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "elf",
        architecture: "arm64",
        availableArchitectures: ["arm64"],
      }),
    ).toMatchObject({ status: "supported" });
  });

  it("declines managed PE images toward the managed-code tools", () => {
    expect(
      provider.inspectTargetSupport({ ...peTarget, managed: true }),
    ).toMatchObject({
      status: "unsupported",
      code: "managed_target_unsupported",
    });
  });

  it("declines universal Mach-O containers and headerless loads", () => {
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/fat",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "mach-o-universal",
        architecture: "arm64",
        availableArchitectures: ["arm64", "x86_64"],
        universalSlice: { offset: 0x4000, size: 0x1000 },
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
      reason: expect.stringContaining("lipo -thin"),
    });
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/ecu.bin",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "raw-binary",
        architecture: "arm",
        availableArchitectures: ["arm"],
        rawLoad: rawLoadAtEntry("0x8000000"),
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
  });

  it("declines unverified architectures and non-executable targets", () => {
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/chre.so",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "elf",
        architecture: "hexagon",
        availableArchitectures: ["hexagon"],
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "architecture_unsupported",
    });
    expect(
      provider.inspectTargetSupport({
        path: "/tmp/app.zip",
        sha256: "a".repeat(64),
        kind: "archive",
        format: "zip",
      }),
    ).toMatchObject({ status: "unsupported", code: "target_kind_unsupported" });
  });
});

describe("Binary Ninja headless profile resolution", () => {
  const installDir = "/opt/binaryninja";
  const apiDir = posix.join(installDir, "python");
  const api = posix.join(apiDir, "binaryninja", "__init__.py");
  const provider = new BinaryNinjaHeadlessProvider(
    config({
      BINARY_NINJA_INSTALL_DIR: installDir,
      REA_BINARY_NINJA_PYTHON: "/usr/bin/python3",
    }),
    {},
    {
      platform: "linux",
      installationHost: host("linux", [api, "/usr/bin/python3"], [installDir]),
    },
  );

  it("commits the observed installation without starting an interpreter", async () => {
    const resolved = await provider.resolveAnalysisProfile(peTarget);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile).toMatchObject({
      provider: BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
      parameters: {
        mode: "owned-headless",
        api_dir: apiDir,
        python_path: "/usr/bin/python3",
        user_plugins: "disabled",
        cache_policy: "live",
      },
    });
    expect(resolved.value.createClient).toBeTypeOf("function");
  });

  it("binds the client factory to the resolved target and profile", async () => {
    const resolved = await provider.resolveAnalysisProfile(peTarget);
    if (!resolved.ok || resolved.value.createClient === undefined)
      throw new Error("expected a bound client factory");
    const profile = resolved.value.profile;
    if (profile === null) throw new Error("expected a resolved profile");
    const foreign = resolved.value.createClient(
      { ...peTarget, sha256: "e".repeat(64) },
      profile,
    );
    const outcome = await foreign.execute("list_procedures", {});
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toBeInstanceOf(ProviderAdapterError);
    expect(outcome.error.userMessage).toContain("different from the resolved");
    expect(await foreign.close()).toMatchObject({ ok: true });
  });

  it("fails profile resolution closed while the installation is unavailable", async () => {
    const unavailable = new BinaryNinjaHeadlessProvider(
      config(),
      {},
      {
        platform: "linux",
        installationHost: host("linux", [], []),
      },
    );
    const resolved = await unavailable.resolveAnalysisProfile(peTarget);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toBeInstanceOf(ProviderAdapterError);
    expect(resolved.error.diagnostics).toMatchObject({
      availability_code: "not_configured",
    });
  });
});
