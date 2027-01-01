import { z } from "zod";

import { rewriteAppImageDesktop } from "./appDownloadDesktop.js";
import { escapeDesktopEntryValue } from "./desktopEntry.js";

export const COMPUTER_ARCHITECTURES = ["amd64", "arm64"] as const;

export const downloadUrlSchema = z
  .url({ protocol: /^https?$/u, abort: true })
  .regex(/^https?:\/\//u)
  .refine(
    (url) => {
      const parsed = new URL(url);
      return parsed.username === "" && parsed.password === "";
    },
    { message: "The URL must not hold a user name or password." },
  );
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

const archivePathSchema = z
  .string()
  .max(255)
  .regex(
    /^[A-Za-z0-9_+@\x2d][A-Za-z0-9._+@\x2d]*(?:\/[A-Za-z0-9_+@\x2d][A-Za-z0-9._+@\x2d]*)*$/u,
  );

export const downloadFields = {
  url: downloadUrlSchema.describe(
    "Where the computer downloads the file when the bundle is put: a release URL that keeps serving these bytes.",
  ),
  sha256: sha256Schema.describe(
    "The file's SHA-256, as its project publishes it; agentenv refuses any other bytes.",
  ),
  architecture: z
    .enum(COMPUTER_ARCHITECTURES)
    .describe("The architecture the file is built for."),
};

export const tarballFields = {
  ...downloadFields,
  program: archivePathSchema.describe(
    "The program to run, by its path inside the archive, such as firefox/firefox.",
  ),
  name: z
    .string()
    .min(1)
    .max(128)
    .refine(
      (name) =>
        [...name].every((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code >= 0x20 && code !== 0x7f;
        }),
      { message: "The name must be one line without control characters." },
    )
    .optional()
    .describe(
      "The name the menu entry REA writes shows; the desktop entry's last part when omitted.",
    ),
};

const desktopEntryId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\x2d]*$/u)
  .max(255)
  .transform((id) => id.replace(/\.desktop$/u, ""));

export const downloadInstallSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("appimage"),
    desktop_entry: desktopEntryId,
    ...downloadFields,
  }),
  z.strictObject({
    kind: z.literal("tarball"),
    desktop_entry: desktopEntryId,
    ...tarballFields,
  }),
]);
export type DownloadInstall = z.output<typeof downloadInstallSchema>;

export const DOWNLOAD_INSTALL_SCRIPT = "install-download.sh";
const APPLICATIONS = "/usr/local/share/applications";

export const downloadPrefix = (
  install: Pick<DownloadInstall, "desktop_entry">,
) => `/opt/rea-apps/${install.desktop_entry}`;

export const downloadedFile = (install: Pick<DownloadInstall, "kind">) =>
  install.kind === "appimage" ? "vendor/app.AppImage" : "vendor/app.tar";

export const downloadedProgram = (install: DownloadInstall): string =>
  install.kind === "appimage"
    ? `${downloadPrefix(install)}/squashfs-root/AppRun`
    : `${downloadPrefix(install)}/${install.program}`;

const word = (value: string): string => {
  if (!/^[A-Za-z0-9._/+@-]+$/u.test(value))
    throw new TypeError(`${JSON.stringify(value)} is not a download path.`);
  return `'${value}'`;
};

const scriptHead = (install: DownloadInstall, purpose: string) => [
  "#!/bin/sh",
  `# Runs as root with the network off: ${purpose}`,
  "set -eu",
  `download="$PWD"/${word(downloadedFile(install))}`,
  `entry=${word(install.desktop_entry)}`,
  `prefix=${word(downloadPrefix(install))}`,
  'rm -rf "$prefix"',
  `mkdir -p "$prefix" ${APPLICATIONS}`,
];

const appImageScript = (install: DownloadInstall): string =>
  [
    ...scriptHead(
      install,
      "extract the AppImage under its folder and install its own desktop entry and icon.",
    ),
    'cd "$prefix"',
    '[ -x "$download" ] || chmod 755 "$download"',
    '"$download" --appimage-extract > /dev/null',
    'rm -f "$download"',
    'desktop="squashfs-root/$entry.desktop"',
    'if [ ! -f "$desktop" ]; then',
    `  echo "The AppImage has no desktop entry $entry.desktop at its top; it has: $(cd squashfs-root && ls -- *.desktop 2>/dev/null | tr '\\n' ' ')" >&2`,
    "  exit 1",
    "fi",
    'chmod -R a+rX "$prefix"',
    `python3 - "$desktop" "${APPLICATIONS}/$entry.desktop" "$prefix/squashfs-root/AppRun" /usr/local/share/icons/hicolor/scalable/apps /usr/local/share/pixmaps <<'PY'`,
    rewriteAppImageDesktop,
    "PY",
    "",
  ].join("\n");

const tarballEntryFile = (install: DownloadInstall) =>
  `applications/${install.desktop_entry}.desktop`;

const tarballScript = (
  install: Extract<DownloadInstall, { kind: "tarball" }>,
): string =>
  [
    ...scriptHead(
      install,
      "unpack the archive under its folder and install the desktop entry REA wrote for its program.",
    ),
    `program=${word(install.program)}`,
    'python3 - "$download" "$prefix" <<\'PY\'',
    "import sys",
    "import tarfile",
    "",
    "with tarfile.open(sys.argv[1]) as archive:",
    '    archive.extractall(sys.argv[2], filter="data")',
    "PY",
    'rm -f "$download"',
    'if [ ! -f "$prefix/$program" ] || [ ! -x "$prefix/$program" ]; then',
    `  echo "The archive has no executable $program; its top holds: $(ls "$prefix" | tr '\\n' ' ')" >&2`,
    "  exit 1",
    "fi",
    'chmod -R a+rX "$prefix"',
    `cp "$PWD"/${word(tarballEntryFile(install))} "${APPLICATIONS}/$entry.desktop"`,
    `chmod 644 "${APPLICATIONS}/$entry.desktop"`,
    "",
  ].join("\n");

const tarballEntry = (
  install: Extract<DownloadInstall, { kind: "tarball" }>,
): string => {
  const name = install.name ?? install.desktop_entry.split(".").at(-1) ?? "app";
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${escapeDesktopEntryValue(name)}`,
    `Exec=${downloadedProgram(install)} %F`,
    "Terminal=false",
    "",
  ].join("\n");
};

export const downloadInstallFiles = (
  install: DownloadInstall,
): readonly { readonly path: string; readonly content: string }[] =>
  install.kind === "appimage"
    ? [{ path: DOWNLOAD_INSTALL_SCRIPT, content: appImageScript(install) }]
    : [
        { path: DOWNLOAD_INSTALL_SCRIPT, content: tarballScript(install) },
        { path: tarballEntryFile(install), content: tarballEntry(install) },
      ];
