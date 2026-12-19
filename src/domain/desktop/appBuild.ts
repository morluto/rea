import {
  BUILD_COMPUTER_SETTINGS,
  BUNDLE_SETTING_VARIABLE,
} from "./buildComputerSettings.js";
import { buildSecretHandleSchema } from "./buildSecrets.js";

import { z } from "zod";

import { absoluteLocalPathStringSchema } from "../localPath.js";
import { excludedValues } from "../schemaConstraints.js";
import {
  appModuleFile,
  aptSources,
  className,
  environmentName,
  py,
  pyList,
  renderEnvToml,
  renderInstallScript,
  renderSmokeTask,
} from "./appExport.js";
import { shellQuote } from "./shellQuote.js";
import {
  COMPUTER_ARCHITECTURES,
  DOWNLOAD_INSTALL_SCRIPT,
  downloadedFile,
  downloadFields,
  downloadInstallFiles,
  downloadUrlSchema,
  sha256Schema,
  tarballFields,
  type DownloadInstall,
} from "./appDownloadInstall.js";
import { INSTALL_SCRIPT, type ExportPackageFile } from "./appExportInstall.js";
import { isArmoredKey } from "./aptRepositories.js";
import { DEBIAN_PACKAGE_NAME } from "./debianPackageFile.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { PYTHON_BUILD_ARCHIVE } from "./appBuildArchive.js";

export const BUILD_NODE_VERSION = "24.24.0";
const NODE_TARBALLS = [
  {
    arch: "amd64",
    platform: "linux-x64",
    sha256: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
  },
  {
    arch: "arm64",
    platform: "linux-arm64",
    sha256: "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31",
  },
] as const;
const LAUNCHER_PACKAGE = "libgtk-3-bin";
const DCONF_PACKAGE = "dconf-cli";
const REA_INSTALL_SCRIPT = "install-rea.sh";
export const BUILD_PACKAGE_FILE = "/opt/rea/package.deb";
const ELECTRON_LAUNCH_SCRIPT = "prepare-electron-launch.sh";
const REA_PAYLOAD = "rea-payload.tar";

const aptPackageSchema = z
  .string()
  .regex(DEBIAN_PACKAGE_NAME)
  .describe("A Debian package name.");
const MAX_EXTRA_PACKAGES = 16;

const extraPackagesSchema = z
  .array(aptPackageSchema)
  .max(MAX_EXTRA_PACKAGES)
  .default([])
  .describe(
    "Archive packages installed beside the app, and by its export, such as a runtime piece it needs that its package does not install.",
  );

export const buildInstallSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("archive"),
    package: aptPackageSchema,
    extra_packages: extraPackagesSchema,
  }),
  z.strictObject({
    kind: z.literal("apt_repository"),
    package: aptPackageSchema,
    uri: downloadUrlSchema,
    suite: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._\x2f\x2d]*$/u),
    components: z.array(z.string().regex(/^[A-Za-z0-9._\x2d]+$/u)).default([]),
    key_file: absoluteLocalPathStringSchema.describe(
      "The repository's signing key on this host, armored or binary.",
    ),
  }),
  z.strictObject({
    kind: z.literal("package_file"),
    url: downloadUrlSchema,
    sha256: sha256Schema,
    architecture: z.enum(COMPUTER_ARCHITECTURES),
    dependencies: z
      .array(aptPackageSchema)
      .default([])
      .describe(
        "Packages apt installs first; dpkg installs the file offline, so its dependencies must be listed.",
      ),
  }),
  z.strictObject({
    kind: z.literal("appimage"),
    ...downloadFields,
    extra_packages: extraPackagesSchema,
  }),
  z.strictObject({
    kind: z.literal("tarball"),
    ...tarballFields,
    extra_packages: extraPackagesSchema,
  }),
]);

export const buildSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("request"),
    desktop_entry: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._\x2d]*$/u)
      .max(255)
      .describe(
        "The desktop entry id the package installs, such as org.xfce.mousepad; the menu opens it with gtk-launch.",
      ),
    electron: z
      .boolean()
      .optional()
      .describe(
        "True when the app is Electron. The install rewrites its desktop entry's command with the same launch policy an export uses, adding --no-sandbox right after the program unless the command already has it. The computer's container does not grant the user namespaces Chromium needs, and Electron exits without that flag.",
      ),
    window_class: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe("The app window's WM_CLASS class, when known."),
    install: buildInstallSchema,
  }),
  z.strictObject({
    kind: z.literal("bundle"),
    path: absoluteLocalPathStringSchema.describe(
      "An agentenv bundle folder whose tasks/smoke.json deploys one computer, such as an exported one.",
    ),
    settings: z
      .record(
        excludedValues(
          z.string().regex(BUNDLE_SETTING_VARIABLE),
          BUILD_COMPUTER_SETTINGS,
          "Build host control names are reserved.",
        ),
        buildSecretHandleSchema,
      )
      .optional()
      .describe(
        "Each environment variable a withheld file's setting reads, as the export's withheld_files names it, mapped to the handle of the secret holding its value; REA supplies the value to the deploy and no result shows it. Build host control names are reserved.",
      ),
  }),
]);
export type BuildSource = z.output<typeof buildSourceSchema>;
export type BuildRequest = Extract<BuildSource, { kind: "request" }>;

export const extraPackagesOf = (source: BuildSource): readonly string[] => {
  if (source.kind === "bundle") return [];
  const { install } = source;
  if (install.kind === "package_file") return install.dependencies;
  return install.kind === "apt_repository" ? [] : install.extra_packages;
};

export const downloadInstallOf = (
  request: BuildRequest,
): DownloadInstall | undefined => {
  const { install } = request;
  if (install.kind !== "appimage" && install.kind !== "tarball")
    return undefined;
  const { extra_packages: _extra, ...download } = install;
  return {
    ...download,
    desktop_entry: request.desktop_entry.replace(/\.desktop$/u, ""),
  };
};

export type ReaPayload =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "download";
      readonly url: string;
      readonly sha256: string;
    };

export interface BuildBundleFile {
  readonly path: string;
  readonly content: string | Uint8Array | { readonly copyFrom: string };
}

const downloadDeclaration = (
  url: string,
  sha256: string,
  to: string,
  arch?: string,
): string =>
  `Download(url=${py(url)}, sha256=${py(sha256)}, to=${py(to)}${arch === undefined ? "" : `, arch=${py(arch)}`})`;

const renderReaInstallScript = (
  packageFile: string | undefined,
): string => `#!/bin/sh
# Build-only layer, run as root with the network off: unpack Node.js and REA into /opt/rea and put both on PATH.
set -eu
mkdir -p /opt/rea/payload${
  packageFile === undefined
    ? ""
    : `
cp ${packageFile} ${BUILD_PACKAGE_FILE}`
}
launcher=$(python3 - <<'PY'
import glob
from pathlib import Path
import tarfile

${PYTHON_BUILD_ARCHIVE}
payload = Path("/opt/rea/payload")
with tarfile.open("${REA_PAYLOAD}") as archive:
    archive.extractall(payload, filter="tar")
    entry, _, problem = inspect_rea_archive(archive)
    if problem is not None:
        raise SystemExit(problem)
launcher = payload / entry
if not launcher.is_file() or not launcher.resolve().is_relative_to(payload.resolve()):
    raise SystemExit("The selected scripts/rea.mjs did not extract as a regular file.")

for name in glob.glob("node-*.tar.xz"):
    with tarfile.open(name) as archive:
        archive.extractall("/opt/rea", filter="tar")
print(launcher)
PY
)
ln -sf /opt/rea/node-v${BUILD_NODE_VERSION}-linux-*/bin/node /usr/local/bin/node
# The archive's top folder is caller-chosen and may contain spaces. The launcher
# runs a fixed path so the shell does not split that folder before Node opens it.
ln -sfn "$launcher" /opt/rea/rea.mjs
printf '#!/bin/sh\\nexec /usr/local/bin/node /opt/rea/rea.mjs "$@"\\n' > /usr/local/bin/rea
chmod 755 /usr/local/bin/rea
rm -f node-*.tar.xz ${REA_PAYLOAD}
`;

const buildInstall = (
  request: BuildRequest,
  name: string,
  payload: ReaPayload,
  aptKey: Uint8Array | undefined,
) => {
  const { install } = request;
  const download = downloadInstallOf(request);
  const architectures =
    install.kind === "archive" || install.kind === "apt_repository"
      ? [...COMPUTER_ARCHITECTURES]
      : [install.architecture];
  if (install.kind === "apt_repository" && aptKey === undefined)
    throw new TypeError("An apt repository needs its key file's bytes.");
  const key =
    install.kind === "apt_repository" && aptKey !== undefined
      ? {
          bytes: aptKey,
          source: {
            uri: install.uri,
            suite: install.suite,
            components: install.components,
            keyFile: `apt-keys/${name}.${isArmoredKey(aptKey) ? "asc" : "gpg"}`,
            keySha256: sha256Hex(aptKey),
          },
        }
      : undefined;
  const packageFile: ExportPackageFile | null =
    install.kind === "package_file"
      ? {
          url: install.url,
          sha256: install.sha256,
          path: "vendor/package.deb",
          architecture: install.architecture,
          dependencies: install.dependencies,
          unreadDependencies: [],
        }
      : null;
  const downloads = [
    ...NODE_TARBALLS.filter(({ arch }) => architectures.includes(arch)).map(
      ({ arch, platform, sha256 }) =>
        downloadDeclaration(
          `https://nodejs.org/dist/v${BUILD_NODE_VERSION}/node-v${BUILD_NODE_VERSION}-${platform}.tar.xz`,
          sha256,
          `node-${arch}.tar.xz`,
          arch,
        ),
    ),
    ...(packageFile === null
      ? []
      : [
          downloadDeclaration(
            packageFile.url,
            packageFile.sha256,
            packageFile.path,
            packageFile.architecture,
          ),
        ]),
    ...(download === undefined
      ? []
      : [
          downloadDeclaration(
            download.url,
            download.sha256,
            downloadedFile(download),
            download.architecture,
          ),
        ]),
    ...(payload.kind === "download"
      ? [downloadDeclaration(payload.url, payload.sha256, REA_PAYLOAD)]
      : []),
  ];
  return {
    architectures,
    packages: [
      ...new Set([
        ...(install.kind === "archive" || install.kind === "apt_repository"
          ? [install.package]
          : []),
        ...extraPackagesOf(request),
        LAUNCHER_PACKAGE,
        DCONF_PACKAGE,
      ]),
    ],
    key,
    packageFile,
    download,
    downloads,
    scripts: [
      REA_INSTALL_SCRIPT,
      ...(packageFile === null ? [] : [INSTALL_SCRIPT]),
      ...(download === undefined ? [] : [DOWNLOAD_INSTALL_SCRIPT]),
      ...(request.electron === true ? [ELECTRON_LAUNCH_SCRIPT] : []),
    ],
  };
};

const renderElectronLaunchScript = (entry: string): string => `#!/bin/sh
# Applications menu -> gtk-launch of this entry. Chromium's sandbox needs user
# namespaces the container does not grant, so adjust the installed command first.
set -eu
entry='${entry}'
desktop=
ifs=$IFS
IFS=:
for dir in \${XDG_DATA_DIRS:-/usr/local/share:/usr/share}; do
  if [ -n "$dir" ] && [ -f "$dir/applications/$entry.desktop" ]; then
    desktop="$dir/applications/$entry.desktop"
    break
  fi
done
IFS=$ifs
if [ -z "$desktop" ]; then
  echo "No installed desktop entry $entry.desktop was found, so its command cannot be adjusted for Electron." >&2
  exit 1
fi
launcher=$(readlink /opt/rea/rea.mjs)
policy="\${launcher%/scripts/rea.mjs}/dist/domain/desktop/appExportInstall.js"
if [ ! -f "$policy" ]; then
  echo "The REA archive must include dist/domain/desktop/appExportInstall.js so an Electron app can use REA's launch policy." >&2
  exit 1
fi
/usr/local/bin/node --input-type=module - "$policy" "$desktop" <<'JS'
import { isUtf8 } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const policy = await import(pathToFileURL(process.argv[2]).href);
if (typeof policy.adjustInstalledDesktopText !== "function") {
  console.error("REA's desktop launch policy did not load from the archive.");
  process.exit(1);
}
const desktop = process.argv[3];
const bytes = readFileSync(desktop);
if (!isUtf8(bytes)) {
  console.error(\`The desktop entry \${desktop} is not valid UTF-8 and could not be adjusted for Electron.\`);
  process.exit(1);
}
const adjusted = policy.adjustInstalledDesktopText(bytes.toString("utf8"), true);
if (!adjusted.ok) {
  console.error(\`The desktop entry \${desktop} could not be adjusted for Electron: \${adjusted.error}.\`);
  process.exit(1);
}
writeFileSync(desktop, adjusted.value);
JS
`;

const renderBuildModule = (
  request: BuildRequest,
  entry: string,
  plan: { readonly className: string },
  install: ReturnType<typeof buildInstall>,
): string => {
  const window =
    request.window_class === undefined
      ? ""
      : `, window={"class": ${py(request.window_class)}}, ready=Ready(window=True)`;
  const sources = aptSources({
    aptSources: install.key === undefined ? [] : [install.key.source],
  });
  return `"""${entry} as an agentenv computer app for building an environment with REA.

Rendered by REA's start_build_computer: the app installed from the request, opened on demand, and REA with Node.js
${BUILD_NODE_VERSION} in /opt/rea. It is for building only; keep it local and never publish it.
"""

from agentenv_protocol.computer import AptSource, ComputerAppEnvironment, Download, Launch, Packages, Ready, RunScript, computer_app, linux


@computer_app(supports=[{"os": {"type": "linux", "display": ["x11"]}, "arch": ${pyList(install.architectures)}}])
@linux(
    packages=Packages(apt=${pyList(install.packages)}),${sources}
    downloads=[${install.downloads.join(", ")}],
    run=[${install.scripts.map((script) => `RunScript(script=${py(script)})`).join(", ")}],
    launch=Launch(at="demand", command=${pyList(["sh", "-c", `cd "$HOME" 2>/dev/null; exec gtk-launch ${shellQuote(entry)}`])}${window}),
)
class ${plan.className}(ComputerAppEnvironment):
    """${entry}, opened on demand for building: it keeps no seed and serves no data operations."""
`;
};

export const renderBuildBundle = (
  request: BuildRequest,
  payload: ReaPayload,
  aptKey?: Uint8Array,
): { readonly name: string; readonly files: readonly BuildBundleFile[] } => {
  const entry = request.desktop_entry.replace(/\.desktop$/u, "");
  const name = environmentName(entry, (candidate) => candidate !== "app");
  const plan = { name, className: className(name) };
  const install = buildInstall(request, name, payload, aptKey);
  const env = `envs/${name}`;
  const file = (path: string, content: BuildBundleFile["content"]) => ({
    path: `${env}/${path}`,
    content,
  });
  const files = [
    file("env.toml", renderEnvToml(plan)),
    file(appModuleFile(name), renderBuildModule(request, entry, plan, install)),
    file(
      REA_INSTALL_SCRIPT,
      renderReaInstallScript(install.packageFile?.path ?? undefined),
    ),
  ];
  if (request.electron === true)
    files.push(file(ELECTRON_LAUNCH_SCRIPT, renderElectronLaunchScript(entry)));
  if (install.packageFile !== null)
    files.push(file(INSTALL_SCRIPT, renderInstallScript(install.packageFile)));
  if (install.download !== undefined)
    for (const { path, content } of downloadInstallFiles(install.download))
      files.push(file(path, content));
  if (install.key !== undefined)
    files.push(file(install.key.source.keyFile, install.key.bytes));
  if (payload.kind === "file")
    files.push(file(REA_PAYLOAD, { copyFrom: payload.path }));
  files.push({ path: "tasks/smoke.json", content: renderSmokeTask(plan) });
  return { name, files };
};
