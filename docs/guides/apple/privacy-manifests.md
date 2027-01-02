# Apple privacy manifests

`inspect_privacy_manifests` / `inspect-privacy-manifests` finds the privacy
manifests in an app, checks them against Apple's documented rules, and shows
which required-reason APIs the app's code imports without declaring them. It
reads local files on Linux, Windows and macOS. It does not run the app and does
not need Xcode.

```bash
rea inspect-privacy-manifests /absolute/path/to/App.ipa --json
```

`path` accepts an `.app` directory, an IPA, or a ZIP that holds an app.

## Bundles

`bundles` has one row for the app and one for each framework, extension or other
bundle with code.

- `expected_manifest` is the location that Apple documents for the bundle:

  | Bundle                                  | Location                                             |
  | --------------------------------------- | ---------------------------------------------------- |
  | iOS, iPadOS, tvOS, visionOS and watchOS | `PrivacyInfo.xcprivacy` at the root of the bundle    |
  | macOS app                               | `Contents/Resources/PrivacyInfo.xcprivacy`           |
  | macOS framework                         | `Versions/<current>/Resources/PrivacyInfo.xcprivacy` |

- `manifest` is `present`, `absent`, or `unknown` when part of the app or the
  manifest itself could not be read.
- `applicability` comes from the platform recorded in the executables. Apple
  requires declared reasons on the iOS family (`required`) and not on macOS
  (`not_required`). It is `unknown` for Mac Catalyst, for mixed platforms, and
  when any executable in the bundle has no readable platform.

## Required-reason APIs

`imports` compares the C functions that each executable imports with the
categories in the bundle's own manifest.

| `status`             | Meaning                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declared`           | The manifest declares every category of the API. `declared_by` names the entry                                                                                  |
| `missing`            | The manifest declares none of its categories, or the bundle has no manifest                                                                                     |
| `category_ambiguous` | The API is in two categories, such as `getattrlist`, and only one is declared                                                                                   |
| `not_established`    | The code refers to a name such as `NSUserDefaults`, which does not show that it uses the covered API, or the manifest could not be read or declares a key twice |

A `declared` API can still have a problem. If a finding has a `key_path` that
starts with the value in `declared_by`, the entry for that API is not valid.

`declared_in_resource_bundles` lists SDK resource bundles that declare the
category. Apple asks for the declaration in the bundle that contains the
executable, so a statically linked SDK's own manifest does not change the
status.

`declared_without_import` lists declared categories for which no import was
seen. This is not an error.

## Manifest findings

`manifests` has every `PrivacyInfo.xcprivacy` in the app. `attribution` is
`bundle`, `resource-bundle`, or `unattributed` when the file is not where Apple
documents it. Each finding has the key path, the value, the rule and the Apple
page that states the rule:

- [TN3181](https://developer.apple.com/documentation/technotes/tn3181-debugging-invalid-privacy-manifest)
- [TN3183](https://developer.apple.com/documentation/technotes/tn3183-adding-required-reason-api-entries-to-your-privacy-manifest)
- [TN3184](https://developer.apple.com/documentation/technotes/tn3184-adding-data-collection-details-to-your-privacy-manifest)

Apple changes its lists of categories, reasons and data types. `value_sets` has
the source and date of the lists that REA uses.

## Limits

The result does not show that App Store Connect accepts the app. Imports come
from the symbol table of each executable. Functions found with `dlsym`, inline
system calls, and Objective-C or Swift calls without their own symbol are not
seen. Code from a static library is part of the executable, so an import cannot
be traced to one SDK. `unread_images` names each executable that was not
compared and the reason.

| Budget                 | Default | Applies to                       |
| ---------------------- | ------- | -------------------------------- |
| `max_entries`          | 65,536  | Files and directories in the app |
| `max_total_bytes`      | 4 GiB   | All file content in the app      |
| `max_manifest_bytes`   | 1 MiB   | One privacy manifest             |
| `max_executable_bytes` | 512 MiB | One executable or library        |

See [limits and recovery](../../reference/limits-and-recovery.md) for what a
result reports when a budget is too small.
