import { IL2CPP_METADATA_VERSIONS } from "./il2cpp/il2cppMetadata.js";
import { digestCanonicalValue } from "./canonicalDigest.js";
import { desktopPathConventions } from "./nativeConvention.js";
import type { DesktopApplication, DesktopFile } from "./desktopApplication.js";

/** The most next probes this projection derives from any one fact. */
export const DESKTOP_PROBES_PER_FACT = 2;

const SATELLITE_ASSEMBLY = /\.resources\.dll$/iu;
const IL2CPP_METADATA_VERSION_SET = new Set<number>(IL2CPP_METADATA_VERSIONS);

const COMPONENT_MARKERS = [
  {
    expression: /(?:^|\/)bepinex(?:\/|$)/iu,
    name: "BepInEx",
    category: "mod-loader" as const,
  },
  {
    expression: /(?:^|\/)melonloader(?:\/|$)/iu,
    name: "MelonLoader",
    category: "mod-loader" as const,
  },
  {
    expression: /(?:^|\/)easyanticheat(?:_eos)?(?:\/|$)/iu,
    name: "Easy Anti-Cheat",
    category: "protection" as const,
  },
  {
    expression: /(?:^|\/)battleye(?:\/|$)/iu,
    name: "BattlEye",
    category: "protection" as const,
  },
  // Native UI stacks and runtimes, by the file names their releases ship.
  {
    expression:
      /(?:^|\/)(?:(?:lib)?qt[56]?core[^/]*\.(?:dll|so(?:\.[0-9]+)*|dylib)|qtcore\.framework|platforms\/(?:lib)?q(?:windows|xcb|cocoa|wayland[^/]*|offscreen|minimal)[^/]*\.(?:dll|so|dylib)|qt\.conf)$/iu,
    name: "Qt",
    category: "ui-framework" as const,
  },
  {
    expression:
      /(?:^|\/)(?:lib)?sdl[23]?(?:-[0-9.]+)?\.(?:dll|so(?:\.[0-9]+)*|dylib)$|(?:^|\/)sdl[23]\.framework$/iu,
    name: "SDL",
    category: "ui-framework" as const,
  },
  {
    expression:
      /(?:^|\/)(?:lib)?wx_?(?:msw|gtk[23]u?|base|osx)[^/]*\.(?:dll|so(?:\.[0-9]+)*|dylib)$/iu,
    name: "wxWidgets",
    category: "ui-framework" as const,
  },
  {
    expression: /(?:^|\/)libgtk-[34][^/]*\.(?:dll|so(?:\.[0-9]+)*|dylib)$/iu,
    name: "GTK",
    category: "ui-framework" as const,
  },
  {
    expression:
      /(?:^|\/)(?:vcruntime140(?:_1)?|msvcp140(?:_[0-9a-z_]+)?|concrt140|ucrtbase)\.dll$/iu,
    name: "Microsoft Visual C++ runtime",
    category: "runtime-library" as const,
  },
  // Third-party service SDKs, by the libraries and frameworks they ship as.
  // Crashpad and Squirrel.Mac are left out: Chromium and Electron ship them
  // whether or not the application reports crashes or updates itself.
  {
    expression:
      /(?:^|\/)(?:(?:lib)?sentry\.(?:dll|so|dylib)|sentry\.framework)$/iu,
    name: "Sentry",
    category: "crash-reporting" as const,
  },
  {
    expression:
      /(?:^|\/)(?:bugsplat(?:rc)?(?:64)?\.dll|bssndrpt(?:64)?\.exe)$/iu,
    name: "BugSplat",
    category: "crash-reporting" as const,
  },
  {
    expression: /(?:^|\/)(?:firebase)?crashlytics\.framework$/iu,
    name: "Firebase Crashlytics",
    category: "crash-reporting" as const,
  },
  {
    expression: /(?:^|\/)bugsnag\.(?:dll|framework)$/iu,
    name: "Bugsnag",
    category: "crash-reporting" as const,
  },
  {
    expression:
      /(?:^|\/)(?:microsoft\.appcenter\.crashes\.dll|appcentercrashes\.framework)$/iu,
    name: "App Center Crashes",
    category: "crash-reporting" as const,
  },
  {
    expression:
      /(?:^|\/)(?:microsoft\.appcenter\.analytics\.dll|appcenteranalytics\.framework)$/iu,
    name: "App Center Analytics",
    category: "analytics" as const,
  },
  {
    expression: /(?:^|\/)firebaseanalytics\.framework$/iu,
    name: "Firebase Analytics",
    category: "analytics" as const,
  },
  {
    expression: /(?:^|\/)mixpanel\.framework$/iu,
    name: "Mixpanel",
    category: "analytics" as const,
  },
  {
    expression: /(?:^|\/)sparkle\.framework$/iu,
    name: "Sparkle",
    category: "auto-update" as const,
  },
  {
    expression: /(?:^|\/)winsparkle\.dll$/iu,
    name: "WinSparkle",
    category: "auto-update" as const,
  },
  {
    // electron-builder writes this feed configuration only when publishing.
    expression: /(?:^|\/)resources\/app-update\.yml$/iu,
    name: "electron-updater",
    category: "auto-update" as const,
  },
] as const;

/** Runtime facades a self-contained .NET or Mono release ships beside its own code. */
const RUNTIME_FACADE =
  /^(?:system(?:\..+)?|microsoft\..+|mscorlib|netstandard|windowsbase|presentationcore|presentationframework|presentationui|reachframework|accessibility|uiautomation[^/]*|directwriteforwarder|mono\..+|unityengine(?:\..+)?)\.dll$/iu;

const baseName = (path: string): string =>
  path.slice(path.lastIndexOf("/") + 1);
const directoryOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
};
const stemOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
};

/**
 * Stems the release names as its own code: a host's `<name>.runtimeconfig.json`
 * or `<name>.deps.json`, and an assembly shipped with its `<name>.pdb`.
 */
const applicationStems = (files: readonly DesktopFile[]): Set<string> => {
  const stems = new Set<string>();
  for (const file of files) {
    if (file.kind !== "file") continue;
    const name = baseName(file.path).toLowerCase();
    const directory = directoryOf(file.path).toLowerCase();
    for (const suffix of [".runtimeconfig.json", ".deps.json", ".pdb"])
      if (name.endsWith(suffix) && name.length > suffix.length)
        stems.add(`${directory}/${name.slice(0, -suffix.length)}`);
  }
  return stems;
};

/** Native executables a release starts from: the shallowest PE .exe or extensionless ELF/Mach-O images. */
const mainExecutables = (files: readonly DesktopFile[]): DesktopFile[] => {
  const executables = files.filter((file) =>
    file.facts.some((fact) => {
      if (fact.kind !== "native-image-header") return false;
      const name = baseName(file.path).toLowerCase();
      return fact.value.format === "pe"
        ? name.endsWith(".exe")
        : !/\.(?:so(?:\.[0-9]+)*|dylib|dll|bundle|node)$/u.test(name);
    }),
  );
  const depth = (file: DesktopFile): number => file.path.split("/").length;
  const shallowest = Math.min(...executables.map(depth));
  return executables.filter((file) => depth(file) === shallowest);
};

const classifyDesktopFiles = (files: readonly DesktopFile[]) => {
  const classified = {
    managed: [] as DesktopFile[],
    /** Managed assemblies whose CLI header declares manifest resources. */
    managedResources: new Set<DesktopFile>(),
    /** Libraries exporting UniFFI scaffolding, with the namespace named. */
    uniffi: [] as { file: DesktopFile; namespace: string | null }[],
    mono: [] as DesktopFile[],
    monoDirectories: new Set<string>(),
    managedIl2cppBackup: [] as DesktopFile[],
    metadata: [] as DesktopFile[],
    supportedMetadata: [] as DesktopFile[],
    il2cpp: [] as DesktopFile[],
    godot: [] as DesktopFile[],
    unityfs: [] as DesktopFile[],
    gamemaker: [] as DesktopFile[],
    unreal: [] as DesktopFile[],
    electron: [] as DesktopFile[],
    electronManifests: [] as DesktopFile[],
    directories: new Map<string, DesktopFile>(),
    markerBasis: COMPONENT_MARKERS.map((): DesktopFile[] => []),
  };

  for (const file of files) {
    let hasCli = false;
    let hasUnityRef = false;
    let hasIl2cppBackup = false;
    let hasMetadata = false;
    let hasSupportedMetadata = false;
    let hasIl2cppLib = false;
    let hasNativeImage = false;
    let hasGodot = false;
    let hasUnityfs = false;
    let hasGamemaker = false;
    let hasUnreal = false;
    let hasElectron = false;
    let hasElectronManifest = false;
    if (file.kind === "directory") classified.directories.set(file.path, file);

    for (const fact of file.facts) {
      switch (fact.kind) {
        case "pe-cli-directory":
          hasCli = true;
          break;
        case "pe-cli-resources":
          classified.managedResources.add(file);
          break;
        case "uniffi-export-convention":
          classified.uniffi.push({ file, namespace: fact.value.namespace });
          break;
        case "unity-assembly-reference":
          hasUnityRef = true;
          break;
        case "unity-il2cpp-backup-convention":
          hasIl2cppBackup = true;
          break;
        case "il2cpp-metadata-header":
          hasMetadata = true;
          if (
            fact.value.raw_version !== null &&
            IL2CPP_METADATA_VERSION_SET.has(fact.value.raw_version)
          )
            hasSupportedMetadata = true;
          break;
        case "il2cpp-library-convention":
          hasIl2cppLib = true;
          break;
        case "native-image-header":
          hasNativeImage = true;
          break;
        case "godot-pck-header":
          hasGodot = true;
          break;
        case "unityfs-header":
          hasUnityfs = true;
          break;
        case "gamemaker-form-header":
          hasGamemaker = true;
          break;
        case "unreal-container-convention":
          hasUnreal = true;
          break;
        case "electron-asar-convention":
          hasElectron = true;
          break;
        case "electron-app-directory-convention":
          hasElectronManifest = true;
          break;
      }
    }

    if (hasCli) {
      classified.managed.push(file);
      if (hasUnityRef) {
        classified.mono.push(file);
        for (const fact of file.facts)
          if (fact.kind === "unity-assembly-reference")
            classified.monoDirectories.add(fact.value.managed_directory);
      }
      if (hasIl2cppBackup) classified.managedIl2cppBackup.push(file);
    }
    if (hasMetadata) {
      classified.metadata.push(file);
      if (hasSupportedMetadata) classified.supportedMetadata.push(file);
    }
    if (hasIl2cppLib && hasNativeImage) classified.il2cpp.push(file);
    if (hasGodot) classified.godot.push(file);
    if (hasUnityfs) classified.unityfs.push(file);
    if (hasGamemaker) classified.gamemaker.push(file);
    if (hasUnreal) classified.unreal.push(file);
    if (hasElectron) classified.electron.push(file);
    if (hasElectronManifest) classified.electronManifests.push(file);
    for (let i = 0; i < COMPONENT_MARKERS.length; i++)
      if (COMPONENT_MARKERS[i]!.expression.test(file.path))
        classified.markerBasis[i]!.push(file);
  }

  return classified;
};

/** Interpret only the facts admitted by the directory reader, never target bytes. */
export const projectDesktopApplication = (
  files: readonly DesktopFile[],
): Pick<
  DesktopApplication,
  "candidates" | "components" | "next_probes" | "deferred_probes"
> => {
  const candidates: DesktopApplication["candidates"] = [];
  const components: DesktopApplication["components"] = [];
  const probes = new Map<string, DesktopApplication["next_probes"][number]>();
  const deferred = new Map<
    string,
    DesktopApplication["deferred_probes"][number]
  >();
  const candidate = (
    family: DesktopApplication["candidates"][number]["family"],
    basis: readonly DesktopFile[],
    rationale: string,
    confidence: "derived" | "inferred" = "derived",
  ) => {
    if (basis.length === 0) return;
    const semantic = {
      family,
      basis_file_ids: [...new Set(basis.map((file) => file.file_id))].sort(),
      rationale,
      confidence,
    };
    candidates.push({
      candidate_id: `dsc_${digestCanonicalValue(semantic, "Desktop runtime candidate")}`,
      ...semantic,
    });
  };
  const probe = (
    operation: DesktopApplication["next_probes"][number]["operation"],
    file: DesktopFile,
    rationale: string,
    priority: DesktopApplication["next_probes"][number]["priority"] = "dependency",
  ) => {
    const semantic = {
      operation,
      path: file.local_path,
      file_id: file.file_id,
      rationale,
      confidence: "inferred" as const,
      priority,
    };
    const probe_id = `dsp_${digestCanonicalValue(semantic, "Desktop next probe")}`;
    probes.set(probe_id, { probe_id, ...semantic });
  };

  const classified = classifyDesktopFiles(files);

  candidate(
    "electron",
    [...classified.electron, ...classified.electronManifests],
    "An app.asar, or an app folder with a package.json, in a resources directory suggests an Electron application; archive validity and execution are unverified.",
    "inferred",
  );
  // The Electron application is the release's own code. Its probes come
  // first, so the stable priority sort keeps them ahead of bundled helpers,
  // including a managed helper that ships its own .runtimeconfig.json.
  for (const file of classified.electron) {
    probe(
      "open_binary",
      file,
      "Select this ASAR target with open_binary, then call inspect_artifact to inventory it before selecting JavaScript sources.",
      "application",
    );
    probe(
      "analyze_javascript_application",
      file,
      "Analyze the candidate application archive with the static JavaScript workflow.",
      "application",
    );
  }
  for (const manifest of classified.electronManifests) {
    const folder = classified.directories.get(directoryOf(manifest.path));
    if (folder !== undefined)
      probe(
        "analyze_javascript_application",
        folder,
        "Analyze the candidate unpacked application folder with the static JavaScript workflow.",
        "application",
      );
  }

  candidate(
    "dotnet",
    classified.managed,
    "PE optional headers declare nonempty CLI directories; CLR execution and metadata validity remain unverified.",
  );
  if (classified.monoDirectories.size > 0) {
    for (const file of classified.managed) {
      const conventions = desktopPathConventions(file.path);
      if (
        conventions.unityPredefinedAssembly &&
        conventions.unityManagedDirectory !== null &&
        classified.monoDirectories.has(conventions.unityManagedDirectory)
      )
        probe(
          "inspect_managed_members",
          file,
          'Inventory types, members and user strings of this Unity predefined script assembly; its references and contents are unverified. Start with detail "summary" and page rows through inspect_analysis_view.',
          "application",
        );
    }
  }
  for (const file of classified.managedIl2cppBackup)
    probe(
      "inspect_managed_members",
      file,
      'Inventory types, members and user strings of this predefined script assembly in a Unity IL2CPP backup folder; its correspondence to the shipped native code is unknown. Start with detail "summary" and page rows through inspect_analysis_view.',
      "application",
    );
  const ownStems = applicationStems(files);
  const isOwn = (file: DesktopFile): boolean =>
    ownStems.has(
      `${directoryOf(file.path).toLowerCase()}/${stemOf(baseName(file.path)).toLowerCase()}`,
    );
  const defer = (
    operation: DesktopApplication["deferred_probes"][number]["operation"],
    reason: DesktopApplication["deferred_probes"][number]["reason"],
    file: DesktopFile,
    rationale: string,
  ) => {
    const key = `${operation}:${reason}`;
    const group = deferred.get(key);
    deferred.set(
      key,
      group === undefined
        ? {
            operation,
            reason,
            count: 1,
            example_file_id: file.file_id,
            rationale,
          }
        : { ...group, count: group.count + 1 },
    );
  };
  const protobufRuntime = files.some(
    (file) => baseName(file.path).toLowerCase() === "google.protobuf.dll",
  );
  for (const file of [...classified.managed].sort(
    (left, right) => Number(isOwn(right)) - Number(isOwn(left)),
  )) {
    const own = isOwn(file);
    // Ownership wins over the name patterns below, as for every probe.
    if (!own && RUNTIME_FACADE.test(baseName(file.path))) {
      defer(
        "inspect_managed_artifact",
        "runtime-facade",
        file,
        "Runtime and framework assemblies (System.*, Microsoft.*, mscorlib, netstandard, UnityEngine and similar) shipped beside the application; inspect one only when the question concerns the runtime itself.",
      );
      continue;
    }
    // Localized satellite assemblies hold only translated resources.
    if (!own && SATELLITE_ASSEMBLY.test(baseName(file.path))) {
      defer(
        "inspect_artifact",
        "satellite-resources",
        file,
        "Localized satellite assemblies (*.resources.dll) hold only translated resources; inventory one with inspect_artifact when the question concerns a language's strings.",
      );
      continue;
    }
    probe(
      "inspect_managed_artifact",
      file,
      own
        ? "Inspect the declared managed metadata and references of an assembly this release names as its own (a matching .runtimeconfig.json, .deps.json or .pdb)."
        : "Inspect the declared managed metadata and references.",
      own ? "application" : "dependency",
    );
    if (classified.managedResources.has(file))
      probe(
        "inspect_artifact",
        file,
        "This assembly embeds manifest resources, such as a WPF <Assembly>.g.resources; inventory and extract them, then decode .baml views with inspect_baml.",
        own ? "application" : "dependency",
      );
    if (protobufRuntime && own)
      probe(
        "recover_protobuf_descriptors",
        file,
        "Google.Protobuf ships with this release; recover the .proto descriptors this assembly's generated Reflection classes embed, as a FileDescriptorSet for decoding captured gRPC or protobuf traffic.",
        "application",
      );
  }
  for (const { file, namespace } of classified.uniffi)
    probe(
      "inspect_uniffi_library",
      file,
      `This library exports UniFFI scaffolding${namespace === null ? "" : ` for namespace ${namespace}`}; recover its objects, methods, functions and checksums without loading it.`,
      "application",
    );

  candidate(
    "unity-mono",
    classified.mono,
    "Managed assemblies in a Unity Data/Managed layout reference UnityEngine assemblies.",
  );
  for (const file of classified.supportedMetadata)
    probe(
      "inspect_il2cpp_metadata",
      file,
      "Inventory this supported-version metadata candidate; complete validity and native binary correspondence remain unverified.",
    );
  if (classified.metadata.length > 0 && classified.il2cpp.length > 0) {
    candidate(
      "unity-il2cpp",
      [...classified.metadata, ...classified.il2cpp],
      "IL2CPP metadata magic and conventionally named native libraries coexist; metadata validity and build correspondence are unverified.",
      "inferred",
    );
    for (const file of classified.il2cpp)
      probe(
        "open_binary",
        file,
        "Inspect this native IL2CPP candidate; metadata-to-address correspondence remains unknown.",
      );
  }
  candidate(
    "godot",
    classified.godot,
    "A standalone or trailer-located Godot pack header was observed; pack contents and encryption are unexamined.",
  );
  for (const file of classified.godot)
    probe(
      "open_binary",
      file,
      "Select this Godot pack carrier with open_binary, then call inspect_artifact to inventory its members, including a pack embedded in an executable's trailer; encrypted packs report their members as unavailable.",
      "application",
    );
  for (const file of classified.unityfs)
    probe(
      "open_binary",
      file,
      "A UnityFS AssetBundle header was observed; member contents and encryption are unexamined.",
    );
  candidate(
    "gamemaker",
    classified.gamemaker,
    "A FORM container begins with a GEN8 chunk; its game resources remain unexamined.",
  );
  candidate(
    "unreal",
    classified.unreal,
    "Unreal Content/Paks paths or an IoStore TOC header suggest an Unreal package layout.",
    "inferred",
  );
  if (candidates.length === 0) {
    const mains = mainExecutables(files);
    candidate(
      "native",
      mains,
      "Native executable headers were observed and no recognised managed, engine or Electron runtime; the UI stack is reported by component markers, and the code is unexamined.",
      "inferred",
    );
    for (const file of mains) {
      const pe = file.facts.some(
        (fact) =>
          fact.kind === "native-image-header" && fact.value.format === "pe",
      );
      if (pe) {
        probe(
          "inspect_pe_imports",
          file,
          "List the DLLs and functions this executable imports; they name its UI, graphics and platform dependencies.",
          "application",
        );
        probe(
          "inspect_pe_resources",
          file,
          "Inventory the resource tree this executable declares (types, names, languages, ranges and hashes); payloads other than group icons stay opaque.",
          "application",
        );
      } else {
        probe(
          "inspect_binary_hardening",
          file,
          "Report this executable's hardening and linkage declarations.",
          "application",
        );
        probe(
          "open_binary",
          file,
          "Open this native executable for deeper analysis.",
          "application",
        );
      }
    }
  }
  for (let i = 0; i < COMPONENT_MARKERS.length; i++) {
    const basis = classified.markerBasis[i]!;
    if (basis.length === 0) continue;
    const marker = COMPONENT_MARKERS[i]!;
    const semantic = {
      name: marker.name,
      category: marker.category,
      basis_file_ids: basis.map((file) => file.file_id),
      confidence: "inferred" as const,
      runtime_presence: "unknown" as const,
    };
    components.push({
      component_id: `dsm_${digestCanonicalValue(semantic, "Desktop component marker")}`,
      ...semantic,
    });
  }
  // Stable within each priority; application probes first.
  const ordered = [...probes.values()].sort(
    (left, right) =>
      Number(right.priority === "application") -
      Number(left.priority === "application"),
  );
  return {
    candidates,
    components,
    next_probes: ordered,
    deferred_probes: [...deferred.values()],
  };
};
