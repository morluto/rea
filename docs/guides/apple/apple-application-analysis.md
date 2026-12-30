# Apple Application Inventory Projection

REA can project one or more authenticated inventory records from
`inspect_artifact` for the same IPA, macOS `.app` directory, ZIP, or DMG into
an Apple application inventory. The projection reports exact paths, content
hashes, detected formats, bundle anatomy, runtime-family hints, and path-based
bridge hypotheses without running the application. It does not parse plist or
CMS semantics or claim observed runtime calls.

Framework hints match complete path segments such as `React.framework`,
`ReactNative.framework`, `hermes.framework`, `Flutter.framework`, and
`UnityFramework.framework`. Substrings in `Preact.framework`,
`Community.framework`, or `MyApp.framework` do not identify those families.
A generic `App.framework` also does not identify Flutter by itself. Runtime
families remain inventory-derived hints, not observed loading. Generic framework
and dylib paths do not establish Swift or Objective-C; this projection does not
decode language metadata. A bridge basis is inferred from the native path and
repeated for each paired script, rather than proving a particular binding.

For example, use the CLI and `jq` to place the complete inspection Evidence
object in the `inventory_evidence` array:

```sh
rea inspect-artifact Example.ipa --detail complete --json > inspection.json
jq -s '{inventory_evidence: .}' inspection.json > projection-input.json
rea project-apple-application-graph projection-input.json --json
```

If you saved the inventory with `--detail summary`, use the parent Evidence
ID in the CLI reply. The bundle holds the complete inventory. Using the
summary's own `summary.evidence_id` instead gives `invalid_request`.
The projection can run after the IPA has moved:

```sh
rea inspect-artifact Example.ipa --detail summary --evidence_output inventory.json --json > summary.json
jq '{inventory_evidence: [{kind: "retained-evidence", evidence_id: .summary.normalized_result.parent_evidence_id}]}' summary.json > projection-input.json
rea project-apple-application-graph projection-input.json --evidence-bundle inventory.json --json
```

For MCP, call `inspect_artifact` with the package's absolute `path` and
`detail: "summary"`. On the same connection, replace `ev_...` below with the
summary's `normalized_result.parent_evidence_id`:

```json
{
  "name": "project_apple_application_graph",
  "arguments": {
    "inventory_evidence": [
      { "kind": "retained-evidence", "evidence_id": "ev_..." }
    ]
  }
}
```

The result includes every component in each inventory category. Bridge
hypotheses are the path-based JavaScript/native pairs within each application
root. To keep their Cartesian expansion bounded, the projection limits the
serialized candidate array to 2 MiB. It computes the pair count and
exact UTF-8 JSON size before creating candidate objects, then retains a
deterministic prefix when the byte budget is exceeded. The result's
`bridge_candidate_coverage` reports total, emitted, and omitted pair counts;
overall coverage becomes `partial` and a limitation explains the omission.
Duplicate inventory pages are merged by artifact identity and occurrence path;
their Evidence IDs remain attached as source Evidence.

Content nodes identify bytes by SHA-256 and report only content-derived formats.
Each occurrence reports its own `artifact_kind`, `artifact_format`, and executable
permission. Identical bytes can therefore appear as a script, resource, or native
addon at different paths without overwriting another occurrence's role. Package
formats such as APK and IPA belong to the occurrence; their ZIP bytes share a
content format. Graph and directory identities use locale-independent Unicode
ordering.

For IPA inventories, archive components outside every application root remain
in the component lists. Their JavaScript and native candidates are grouped with
other unrooted components, preserving the inventory projection's path pairing
semantics without attributing them to an application bundle.

Check `inventory_complete` and `coverage.status` separately. A complete
authenticated inventory can still produce `partial` coverage when some
candidate hypotheses or component contents are unavailable. Component
arrays still list the components identified in the supplied pages. A
partial result leaves component absence unknown.

`unavailable_components` lists unread files, such as encrypted archive
members. It preserves their path, format, encryption flag and limitations,
with a null content identity. Application-root and AppleDouble attribution
still apply. Directory identities remain in the inventory, and links appear
in `symlinks`.

## Application roots

| Inventory root                         | Application root                                    |
| -------------------------------------- | --------------------------------------------------- |
| IPA                                    | Each `Payload/<Name>.app`                           |
| `.app` directory                       | `.`, the inventoried bundle itself                  |
| Directory, ZIP, or DMG containing apps | Each outermost `<Name>.app` followed by `Contents/` |

File and slice occurrences supply component endpoints. Directory tree identities
remain in source inventory and bundle anatomy, and links remain in `symlinks`.

Root and layout discovery use known directories and ancestors implied by deeper
inventory paths. A leaf file or symlink named `*.app`, `Contents`, or `Versions`
does not establish that directory. Directory and authenticated-file identity are
selected before applying anatomy case preferences, so a file cannot shadow a
folded directory name or a directory shadow a metadata/signature file.

ZIP archives made with `ditto -c -k --keepParent` report `<Name>.app`. A DMG
reports `<image>.dmg/<Volume>/<Name>.app`; DMG child inventory needs the native
macOS mounting adapter. When a DMG has only its root identity, the projection is
`partial` and says that bundle absence is unknown. Other inventory formats, such
as APK or ASAR, are rejected as input errors.

A raw disk image can fail before child inventory starts. If
`rea inspect-artifact ./capture.dmg --json` reports `target_unavailable`
with `details.constraint` set to `file_format_rejected`, check
`details.reason`. The byte counts describe the incomplete field. Check
where the capture ends to identify which structure was cut short.

- A 520-byte capture ending with `EFI PART` at offset 512 has only 8 of
  the minimum 92 bytes of the GPT header.
- A 513-byte capture starting with `ER` and ending with `P` at offset 512
  has only the first byte of the Apple partition map signature `PM`.
  The two bytes required in this case cover the signature alone.
- A 1026-byte capture ending with `H+` at offset 1024 reports a truncated
  HFS+ volume header with 2 bytes available. An HFSX capture ending with
  `HX` and a zero byte at the same offset reports 3 available. Both need
  4 bytes to read the signature and version. The diagnostic names HFS+
  in both cases.

Recover the complete image before retrying. Changing the mounting adapter
cannot supply the missing bytes.

An inventoried directory whose name ends in `.app` is its own root even when its
inventory is partial or lacks `Contents/`. For directory, ZIP, and DMG
inventories, components outside every application root are not attributed to
the application. This covers installers, disk-image extras, and AppleDouble
sidecars, which therefore stay out of runtime families and bridge candidates. A
limitation reports how many inventoried entries were left out. IPA projection
still lists every archive component, including `SwiftSupport/`.

`platforms` lists `macos` for application roots with `Contents/`. It lists `ios`
for shallow application roots that have an `Info.plist` at their root. An
application root with neither, such as an empty inventory, has no platform.

## macOS bundle anatomy

`bundles` lists each application root and nested directories with recognized
bundle extensions. When you set `include_bundle_placement: true`, it also
includes dotted directories with bundle anatomy (`Contents/`, `Versions/`, or
a root `Info.plist`), such as an Automator `.action`. Each bundle reports its
`parent_path`, `layout`, `info_plist_path`, `executable_candidates`, and
`signing_paths`.

| Layout                | Meaning         | Content directory                             |
| --------------------- | --------------- | --------------------------------------------- |
| `macos-deep`          | Has `Contents/` | `Contents/`, executables in `Contents/MacOS/` |
| `versioned-framework` | Has `Versions/` | Each real `Versions/<version>/`               |
| `shallow`             | Neither         | The bundle directory itself                   |

Roles are path conventions (`role_basis: "path-convention"`):

| Role                 | Path                                                            |
| -------------------- | --------------------------------------------------------------- |
| `app-extension`      | `*.appex`                                                       |
| `xpc-service`        | `*.xpc`, including XPC services inside frameworks               |
| `framework`          | `*.framework`                                                   |
| `system-extension`   | `*.systemextension`                                             |
| `driver-extension`   | `*.dext`                                                        |
| `plug-in`            | `PlugIns/*.bundle`, `*.plugin`, `*.qlgenerator`, `*.mdimporter` |
| `resource-bundle`    | `Resources/*.bundle`, such as SwiftPM resource bundles          |
| `bundle`             | Any other `*.bundle`, or a dotted directory with bundle anatomy |
| `login-item`         | `Contents/Library/LoginItems/*.app`                             |
| `helper-application` | `Contents/Helpers/*.app`                                        |
| `nested-application` | Any other nested `*.app`                                        |

The components also list:

- `privileged_helpers`: files directly in `Contents/Library/LaunchServices/`,
  where SMJobBless helpers live;
- `launchd_plists`: `.plist` files directly in `Contents/Library/LaunchAgents/`
  (`domain: "agent"`) or `Contents/Library/LaunchDaemons/` (`domain: "daemon"`),
  as used by SMAppService;
- `helpers`: files directly in `Contents/Helpers/`.

Symlinks are reported by path in `symlinks`. Their targets are not inventoried,
so a versioned framework is described through its real `Versions/<version>/`
directories rather than `Versions/Current`. A framework's `info_plist_path` is
`null`, with a limitation explaining why, when it has more than one real
`Versions/<version>/` directory (even if only one of them holds a plist,
because `Versions/Current` decides which one applies) or when its single
version directory has no `Resources/Info.plist`.

A `shallow` bundle's `info_plist_path` is its root `Info.plist`. Without one,
it is `Resources/Info.plist`: a flattened macOS framework keeps its binary,
`_CodeSignature/`, and `Resources/` directly in the `.framework`, like a single
`Versions/<version>/` directory without the `Versions/` wrapper.

AppleDouble sidecar files (`._*` and `__MACOSX/`) are inventory facts, but they
describe neighbouring files. They are excluded from roots, bundle roles, and the
anatomy components.

Without `artifact_path` the projection does not read plists. With it, the
projection reads only the ones needed for
[background jobs, services and helpers](#background-jobs-services-and-helpers).
Use `inspect_plist` on a bundle's `info_plist_path` to read
`CFBundleExecutable`, URL schemes, usage descriptions, and any CarPlay scene
declaration (see [CarPlay detection](#carplay-detection)).
MCP calls require an existing `open_binary` or `open_bundle_resources` session,
including when `inspect_plist.path` is explicit. For a bundle without a resolved
executable, open its resource session first. The CLI `rea inspect-plist <path>`
opens the selected artifact for its one invocation.
Use `inspect_signature` on an executable candidate for code-signing claims.
Its identity, hashes, designated requirement, entitlements and runtime state
describe one slice, `slices.described`, whose signing state is the top-level
`signed`. For a universal file, `slices.architectures` lists every slice
codesign can select, `slices.checked` the ones whose own signing state was
read, and `slices.unsigned` those reported unsigned. Any other slice in
`architectures` that is not in `checked`, and any slice behind
`unmapped: true`, has an unknown signing state.
A slice that some codesign releases do not know by name, such as `arm64e.x1`, is
requested by CPU type and subtype instead, so `provenance` shows
`-a 16777228,12`.

## Bundle placement

Set `include_bundle_placement` to `true` in the projection's JSON request
to compare observed placement with Apple's
[Placing content in a bundle](https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle).
The opt-in result includes `bundle_placement` with findings and rule coverage.
A finding reports a mismatch with that documented layout. It is not a verdict
that the bundle is malicious or will fail to sign, install, or launch. The check
is static: it never signs, verifies, or launches target code.

Each finding lists the `rules` it cites, the `bundle_path` and `bundle_layout`
whose rule applies, the examined `location`, the offending `path` and its
`entry_kind`, and `mach_o_image_count`, the number of Mach-O images at or below
`path`. `mach_o_images` lists each of those images once, with its `path` and
`format`. A finding rests on the listed images at or below its `path`, so nested
findings share image records instead of repeating them, and the output grows
with the inventory rather than with nesting depth.

A Mach-O image is a file whose inventory format, `mach-o` or
`mach-o-universal`, comes from its magic bytes. The filename extension is never
the basis, so scripts and other files are resources.
Members of inventoried archives, such as files inside `app.asar` or an
application found inside an inventoried `.zip`, are not placed in the bundle and
are not examined. Partial inventory pages can list an archive's members without
the archive itself, so with partial coverage a path is placed only when every
directory above it is listed. Any other path, and a bundle whose own directory
is not listed, is not evaluated, and each rule's limitations name the first
such path. A path the inventory repeats has no single content identity, so it
is examined as unknown.

| Rule                                  | Bundles                                                   | Finding                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code-in-resource-location`           | `macos-deep`, `versioned-framework`                       | Each Mach-O image under `Contents/Resources/` or `Versions/<version>/Resources/`. Images inside a nested bundle share one finding for the outermost bundle; an ordinary folder is not grouped. |
| `framework-root-content`              | `versioned-framework` with the `framework` role           | A framework root entry other than `Versions/` and symlinks, or a `Versions/` entry other than a version directory and the `Current` symlink.                                                   |
| `grouping-directory-in-code-location` | `macos-deep`, `versioned-framework`, iOS-family `shallow` | A directory directly in a code location that contains a Mach-O image and whose own bundle anatomy is absent.                                                                                   |
| `dotted-directory-name`               | As above                                                  | Also cited by a grouping-directory finding whose name contains a dot.                                                                                                                          |
| `standalone-dynamic-library`          | None                                                      | Not evaluated.                                                                                                                                                                                 |
| `framework-in-nested-bundle`          | None                                                      | Not evaluated.                                                                                                                                                                                 |

Code locations follow Apple's table. In a `macos-deep` bundle they are
`Contents/MacOS/`, `Frameworks/`, `PlugIns/`, `Helpers/`, `XPCServices/`, and
`Library/Automator/`, `QuickLook/`, `LaunchServices/`, `LoginItems/`,
`Spotlight/`, and `SystemExtensions/`. A framework version's code locations are
`Frameworks/`, `PlugIns/`, and `Helpers/`. The layout comes from an observed
`Versions/` directory, which any bundle can contain, so framework-only rules and
locations also require the `framework` role. A `shallow` bundle with a root
`Info.plist` has an iOS-family layout; its code locations are `Frameworks/` and
`PlugIns/`. `AppClips/` and `Watch/` are omitted because they are iOS-only and
the layout does not establish iOS.

The macOS rules apply only to observed `macos-deep` and `versioned-framework`
layouts; Apple's macOS rules also cover Mac Catalyst. A shallow layout does not
tell iOS, tvOS, watchOS, and visionOS apart. The standalone-dylib and
nested-framework rules need the bundle platform from target content, such as
the main executable's build-platform load command, and the standalone-dylib
rule also needs each image's Mach-O file type. The projection reads only
inventory paths and content formats, so neither rule is evaluated: each reports
`unknown` with a limitation that starts "Not evaluated". Their missing findings
are unknown, not compliance.

`rules` reports each rule's Apple statement, `status`, `evaluated_bundles`, and
`limitations`. A rule's `status` is the shared coverage status: `complete`,
`partial`, or `unknown` for a rule that is not evaluated. It is `partial` when
source inventory coverage is partial, or when an examined file
has an `unknown` format, unavailable content, a node outside the supplied
pages, or a path the inventory repeats. An empty findings list then does not establish a clean bundle.
`evaluated_bundles: 0` means that no bundle has a layout the rule covers.

The placement projection requires bundle anatomy to corroborate a nested
bundle. A filename suffix or empty layout directory alone is insufficient.
An `Info.plist` in the layout's metadata location, a Mach-O image in a
`Contents/MacOS/` directory, or a matching framework executable corroborates
the relevant layout. Partial inventories can omit this anatomy, so a dotted
directory with unresolved anatomy has no grouping finding.

The default request preserves the original bundle inventory and its
`projection_id`. The opt-in identifier covers the full result, including rule
coverage when findings are empty. Omission of `bundle_placement` means
placement was not evaluated.

## Background jobs, services and helpers

To see what a macOS app runs in the background and who may talk to what, pass
the inventoried application as `artifact_path`:

```sh
rea inspect-artifact /Applications/Example.app --detail complete --json > inspection.json
jq -s '{inventory_evidence: ., artifact_path: "/Applications/Example.app"}' inspection.json > projection-input.json
rea project-apple-application-graph projection-input.json --json
```

`artifact_path` is the `.app` directory, IPA or ZIP that was inventoried. MCP
needs an absolute path; the CLI also accepts a relative one. For a DMG, mount it and inspect the `.app` directory inside. REA
reads only the property lists and helper files it needs and checks each one
against the inventoried SHA-256. Nothing is launched or registered. One file is
read up to `max_declaration_bytes` (default 256 MiB, at most 1 GiB); a larger
one is reported as unknown.

`relationships` then lists what the bundle declares. It is `null` when
`artifact_path` was not given, and an empty array when the application declares
none of these:

| `kind`              | From → to                                           | Declared values                                                                                                        |
| ------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `launchd-job`       | Bundle → plist in `LaunchAgents` or `LaunchDaemons` | `domain`, `label`, `bundle_program`, `program`, `program_arguments`, `associated_bundle_identifiers`, `program_target` |
| `mach-service`      | launchd plist or helper → nothing                   | `service_name`                                                                                                         |
| `xpc-service`       | Enclosing bundle → `.xpc`                           | `service_name`, `service_type`, `run_loop_type`, `join_existing_session`, `environment_variable_names`                 |
| `privileged-helper` | App → file in `Contents/Library/LaunchServices`     | `helper_requirement`, `client_requirements`, `label`                                                                   |
| `login-item`        | App → app in `Contents/Library/LoginItems`          | `bundle_identifier`                                                                                                    |
| `system-extension`  | App → bundle in `Contents/Library/SystemExtensions` | `bundle_identifier`                                                                                                    |

- `program_target` resolves `BundleProgram` inside the owning bundle:
  `inventoried`, `symlink` or `missing`. An absolute `Program` or first
  `ProgramArguments` entry is `outside-inventory` and is not looked up.
- `service_type_documented` is `false` for a `ServiceType` other than
  `Application`, the only value Apple documents. The value is still reported.
- `helper_requirement` is what the app expects of the helper, from its
  `SMPrivilegedExecutables`. `client_requirements` is what the helper expects of
  its clients, from its own `SMAuthorizedClients`. Both are copied as text. Their
  syntax is not checked and they are not evaluated against a signature.
- A privileged helper has two name checks. `helper_file` and
  `application_entry` say whether the file and the app's entry exist, so a
  renamed helper appears as two edges. A helper path behind a symbolic link is
  `unknown`, because links are not followed. `label_check` compares the embedded
  launchd `Label` with the expected name. System extensions have
  `file_name_check`, which compares the file name with the bundle identifier.

A helper's property lists are read from the Mach-O sections
`__TEXT,__info_plist` and `__TEXT,__launchd_plist`. Apple's documentation does
not name these sections, so their sources carry `basis: "toolchain-convention"`.
When the slices of a universal helper embed different lists, the shared fields
are `null` and `slices` holds the values of each architecture.

Each edge lists its `sources`: the file, its SHA-256, the Mach-O section and
architectures if any, and the key path behind each reported field. `status` is:

- `declared`: every value was read. `problems` may still note a missing section.
- `malformed`: a property list does not decode, or a key has the wrong type. The
  raw value is in `malformed_values`.
- `unknown`: a file could not be read or no longer matches the inventory. REA
  reads property lists up to 16 MiB and helpers up to 256 MiB.

Any edge that is not `declared` makes the overall coverage `partial` and adds a
limitation naming the file. Relationships describe the bundle. They do not show
what launchd has loaded, what the user approved, or which clients connected.

## CarPlay detection

An app declares CarPlay support in two places, and REA reads both without
launching anything. Neither declaration establishes a runtime CarPlay session,
the templates the app presents, or support in a particular vehicle.

- `inspect_plist` returns `carplay` projected from the plist's
  `UIApplicationSceneManifest`: `declared`, each configured CarPlay scene
  (`role`, `configuration_name`, `scene_class_name`, `delegate_class_name`),
  `supports_dashboard_navigation_scene`,
  `supports_instrument_cluster_navigation_scene`, and
  `instrument_cluster_navigation_scene_options_declared` (the presence of
  `CPInstrumentClusterNavigationSceneOptions`). At most 32 scene records are
  retained; `scenes_total` counts every declared entry under the recognized
  roles and `scenes_truncated` says when records were omitted (the complete
  plist remains in the result's `value`). The recognized roles are
  `CPTemplateApplicationSceneSessionRoleApplication`,
  `CPTemplateApplicationDashboardSceneSessionRoleApplication`, and
  `CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication`.
- `inspect_signature` returns `carplay` projected from the signed
  entitlements: each recognized entitlement with its `category`, whether Apple
  has `deprecated` it, and whether it is `enabled`; the enabled `categories`;
  and `video_supported`.

| Entitlement                                            | Category                 |
| ------------------------------------------------------ | ------------------------ |
| `com.apple.developer.carplay-audio`                    | audio                    |
| `com.apple.developer.carplay-communication`            | communication            |
| `com.apple.developer.carplay-driving-task`             | driving-task             |
| `com.apple.developer.carplay-charging`                 | ev-charging              |
| `com.apple.developer.carplay-fueling`                  | fueling                  |
| `com.apple.developer.carplay-maps`                     | navigation               |
| `com.apple.developer.carplay-parking`                  | parking                  |
| `com.apple.developer.carplay-public-safety`            | public-safety            |
| `com.apple.developer.carplay-quick-ordering`           | quick-food-ordering      |
| `com.apple.developer.carplay-video`                    | video                    |
| `com.apple.developer.carplay-voice-based-conversation` | voice-based-conversation |
| `com.apple.developer.carplay-messaging` (deprecated)   | communication            |
| `com.apple.developer.carplay-calling` (deprecated)     | communication            |
| `com.apple.developer.playable-content` (deprecated)    | audio                    |

`video_supported: true` means the signed binary declares Apple's CarPlay
video app category. That is detection of the declaration only: REA does not
decode or play a CarPlay video stream, and media asset payloads in artifacts
are [not decoded](../../media-asset-headers.md).

Limits of the two declarations:

- Scenes may be declared dynamically in code instead of in Info.plist, so
  `declared: false` means only that this plist declares no CarPlay scene.
- An entitlement key whose value is not a Boolean is reported with
  `enabled: null` and is not counted in `categories`; for the video key this
  also leaves `video_supported: null` rather than false. A plist scalar
  (such as data) where a dictionary is expected likewise stays unknown
  instead of looking like a dictionary.
- When codesign returns no entitlements for the inspected slice, the
  signature result reports `status: "unknown"` and `video_supported: null`
  rather than no CarPlay support. An observed empty entitlements dictionary
  reports `status: "observed"` with no categories.

## Dylib load resolution

`trace_dylib_resolution` answers which file each Mach-O dylib load reaches. It
runs on the active Mach-O, or on every executable in the active `.app`. Each
executable in a bundle (the main app, XPC services, app extensions, login items,
privileged helpers, and helper tools) is a separate process root with its own
`@executable_path`.

```sh
rea trace-dylib-resolution MyApp.app --json
rea trace-dylib-resolution MyApp.app --root Contents/MacOS/MyApp --architecture arm64 --json
```

```json
{
  "name": "trace_dylib_resolution",
  "arguments": { "roots": ["Contents/MacOS/MyApp"], "architecture": "arm64" }
}
```

Load commands are parsed in TypeScript from Mach-O and FAT headers, including
the `dylib_use_command` encoding newer linkers emit for flags such as delayed
initialization, and `LC_LAZY_LOAD_DYLIB_INFO` (`0x3a`). That command stores its
install name in a linkedit payload rather than in the load command itself.
Its flag and chain-start image offsets must lie in the slice VM range, which
is dyld's one-page floor extended by every segment except `__LINKEDIT`,
measured from the `__TEXT` vmaddr. Payload strings must start after the 24-byte
header. The load-path NUL must occur before the payload's final byte, matching
dyld's scan. Distinct payload bytes and payload-range lookups stay within the 16 MiB
limit, and a file range already read is reused. String scanning and UTF-8
checks count every reference, including repeats and overlaps, and stop at that
same aggregate. A slice retains at most 1024 of these commands; further copies are
unsupported instead of becoming one traced edge each. Symbol references,
including repeats, stop at 65536 per slice. A larger table is unsupported
instead of caching one string per offset.
Nothing is executed and no Apple tool is required, so the tool also works off
macOS.

Each Mach-O slice can declare its own install name with `LC_ID_DYLIB`.
If a slice repeats that command, the trace marks the candidate as
`malformed`, even when the two names agree.

Resolution follows dyld:

- `@executable_path` is the directory of the process root's executable. It is
  undetermined when the root is a library.
- `@loader_path` is the directory of the image that holds the load command, or
  of the image that owns the `LC_RPATH` entry being expanded.
- `@rpath` tries each `LC_RPATH` of the loading image first, then those of the
  image that loaded it, up to the process root.
- Dependencies load dependents-first in load-command order, and each image
  loads once per process. A later @rpath request whose install name matches an
  already loaded image reuses it. Loading an image and expanding its dependencies
  are separate: an already loaded sibling can first be expanded through another
  dependency, inheriting that traversal's rpath stack. Cycles do not expand an
  image twice, and lazy edges do not establish a launch-time traversal chain.
- Symlinks such as `Versions/Current` are followed inside the analyzed root.
  An escape through `..` or an absolute link is `escapes-target`.
- Dyld path components are POSIX names. On Windows hosts, link text uses `\`
  as its separator, and a dyld component that contains `\` or `:` cannot name
  a file in the analyzed root, so its candidate is `absent`.

Each edge lists every candidate path tried, with its outcome: `resolved`,
`absent`, `not-mach-o`, `malformed`, `unsupported` (recognized Mach-O outside
parser coverage, such as big-endian images), `architecture-missing`,
`not-loadable`, `platform-mismatch`, `outside-target`, `escapes-target`, or
`undetermined`. `not-loadable` means a
matching-architecture Mach-O image was found but it is not a dylib and cannot
satisfy a dylib dependency. `platform-mismatch` means a matching-architecture
dylib was found but its observed platform is incompatible with the process.
These outcomes reject that candidate; dyld search may continue and resolve a
later candidate. Candidate outcomes describe individual search paths, while
`resolution.status` describes the final edge. For each selected process-root
slice, candidate slices are matched by CPU type and dyld's subtype preference
order, independently of FAT table order. An ARMv7s root slice prefers ARMv7s,
then ARMv7; other known ARM32 subtypes use their compatibility rows from
[Apple's dyld source](https://github.com/apple-oss-distributions/dyld/blob/dyld-852.2/src/dyld2.cpp#L2811-L3105).
An `x86_64h` process also loads generic `x86_64`. Unknown ARM32 subtype policy
remains undetermined when ARM32 candidate slices exist. This is a static model
keyed to the selected root slice; it does not observe the target device's host
CPU or prove which slice the device will execute. The edge's `resolution` is
one of:

| Status         | Meaning                                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolved`     | An image inside the analyzed root loads, and no earlier candidate was undeterminable.                                                                          |
| `conditional`  | An in-root image may load, but an earlier outside candidate, unmodeled environment input, or unknown platform compatibility can change which image dyld loads. |
| `unresolved`   | Every candidate is definitively absent or unusable inside the root.                                                                                            |
| `undetermined` | No candidate resolves inside the root, and some candidate lies outside it or depends on the environment.                                                       |

A `conditional` image is still traced, because it is an in-root candidate
that may load. Every edge below it has `loader_conditional: true`, and a
request that reuses it by install name is `conditional` too. A definitely loaded
image can also first expand through a conditional chain: its dependency edges
then have `loader_conditional: true`, while later reuse of the image retains its
definite first-load result.

An in-root dylib with no platform load command remains unknown unless the root is an executable
with observed macOS platform and the candidate's CPU type is x86_64, i386, or arm64. In that macOS context,
[Apple's dyld](https://github.com/apple-oss-distributions/dyld/blob/fd8d0c4d52320ebf64db34f3cb280310d905c5ae/mach_o/UnsafeHeader.cpp#L1137-L1145) supplies an implicit macOS platform to legacy dylibs on those CPU
types. The candidate records `platform_basis: "macos-dyld-implicit"`; the
reported slice fields `platform: null` and `platforms: []` remain the parsed
facts. For other process contexts the platform remains unknown, coverage is
partial, and the candidate is not treated as incompatible. If a later known
candidate resolves, it remains the traced image with conditional resolution;
the trace does not claim the unknown candidate's dependency graph. Findings on
conditional edges say that they apply only if the conditional image loads.

Absolute install names that name a path beneath the analyzed root are checked
within that root, with symlinks and `..` resolved by the same bounded tree
resolver. Absolute paths outside the root, such as
`/usr/lib/libSystem.B.dylib`, are `outside-target`; on macOS 11 and later most
system libraries live in the dyld shared cache rather than on disk, so REA does
not check them against the host. Mach-O path strings are not converted from
`file:` URLs or looked up through unrelated host paths.

`findings` are derived, not observed:

- `required-load-unresolved`, `weak-load-unresolved`, and `lazy-load-unresolved`.
  `LC_LAZY_LOAD_DYLIB` and `LC_LAZY_LOAD_DYLIB_INFO` dependencies are resolved
  but not traversed, because dyld loads them on first use; an unresolved one is
  not a launch failure. `LC_LAZY_LOAD_DYLIB_INFO` has no compatibility version,
  so those fields are null. Its may-be-missing flag is reported as `weak`, and
  an unresolved dependency with that flag is not a first-use failure: dyld
  continues if the image is absent.
- `earlier-rpath-candidate-absent`: a compatible Mach-O placed at an earlier
  modeled search path could take precedence, subject to unmodeled search inputs
  and code-signing library validation. These findings do not establish which
  image dyld will load; use `inspect_signature` for signing metadata.
- `dyld-environment-present`: preserves observed `LC_DYLD_ENVIRONMENT` entries.
  Only an executable root supplies process settings; entries on library and
  other non-executable roots do not alter resolution or coverage. Applicable
  executable image-selection overrides are not modeled.

Empty dyld settings have different consumers. Modern dyld appends a slash and
image name to ordinary and fallback directory entries, so an empty entry can
search `/child.dylib` or `/Foo.framework/Foo`. REA retains uncertainty for those
unchecked paths; an empty fallback does not preempt an ordinary-search hit.
Empty versioned-directory lists do not scan a directory, and empty suffixes
only repeat the original candidate, so they do not add search uncertainty.
Reported command values are retained in all cases.

`verify:macos-bundle` checks the parser against `otool -l` for every traced
image. It also compares the predicted load order of two process roots with the
images dyld actually loads (`DYLD_PRINT_LIBRARIES`).
