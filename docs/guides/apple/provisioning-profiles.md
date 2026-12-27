# Apple provisioning profiles

`inspect_provisioning_profile` / `inspect-provisioning-profile` answers what an
Apple provisioning profile allows and whether an app's signed entitlements fit
it. It reads local files on Linux, Windows and macOS. It does not run the app
and does not need Xcode or `security`.

```bash
rea inspect-provisioning-profile /absolute/path/to/App.app --json
```

`path` accepts:

- a `.mobileprovision` or `.provisionprofile` file
- an app or app extension directory
- an IPA. The single app under `Payload/` is used. Set `bundle_path` to read
  another bundle, such as `Payload/App.app/PlugIns/Widget.appex`.
  `other_profiles` lists the profiles of the bundles that were not read.

Select the app or IPA when you can. A profile file alone cannot show which
entitlements an app is signed with. An app without a profile returns
`"profile": null`. This is normal for App Store downloads and for many Mac apps.

## Profile facts

- `cms` holds the signer certificates and the digest of the signed content.
- `distribution` is derived from two keys:

  | Keys in the profile                         | `kind`                       |
  | ------------------------------------------- | ---------------------------- |
  | `ProvisionsAllDevices` is true              | `developer-id-or-enterprise` |
  | `ProvisionedDevices` lists devices          | `development-or-ad-hoc`      |
  | Neither key                                 | `consistent-with-app-store`  |
  | Both keys, or a value of an unexpected type | `unknown`                    |

- `expiration.expired` compares the date with `observed_at`, the clock of the
  computer that ran the inspection.
- `developer_certificates` lists each certificate. One that cannot be read stays
  in the list as `undecodable`.
- `der_profile` compares the property list with `DER-Encoded-Profile`, a second
  copy that newer profiles carry. `differing_keys` names every key whose value
  is different.
- `undocumented_keys` keeps the keys that Apple does not document, such as
  `Name` and `TeamIdentifier`, as they appear.

## Entitlement comparison

`entitlement_comparison` reads the entitlements from the signature of the main
executable and checks each one against the profile. All architectures must be
signed with the same entitlements. Otherwise `status` is `unknown` and `slices`
shows what each one has. `status` is also `unknown` when a key is declared more
than once in the property list REA has to rely on, because readers may keep
different values.

| `result`            | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `exact`             | The profile lists the value                                         |
| `wildcard`          | The value matches a pattern such as `TEAMID.*`, shown in `patterns` |
| `unrestricted`      | macOS does not need a profile for it                                |
| `value-not-allowed` | The profile has the key, but not the values in `values_not_allowed` |
| `not-in-allowlist`  | The profile does not have the key                                   |

`unused` lists entitlements that the profile allows and the app does not claim.

On macOS, REA treats every `com.apple.security.` entitlement as unrestricted.
That covers the ones Apple names in
[TN3125](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles),
such as App Sandbox and Hardened Runtime, and others that macOS also runs
without a profile, such as `com.apple.security.virtualization`.
`not-in-allowlist` does not prove that the app fails to run, because Apple
documents only part of the entitlements that macOS leaves unrestricted.

## Limits

Signatures and certificate chains are reported and not verified. The result does
not show that Apple issued the profile, that a certificate is still valid, or
that a device would accept the app.

| Budget                 | Default | Applies to                                  |
| ---------------------- | ------- | ------------------------------------------- |
| `max_file_bytes`       | 1 GiB   | The selected file, or a bundle's executable |
| `max_profile_bytes`    | 1 MiB   | The profile                                 |
| `max_executable_bytes` | 256 MiB | An executable inside an IPA                 |
| `max_entries`          | 65,536  | Entries in an IPA                           |

See [limits and recovery](../../reference/limits-and-recovery.md) for what a
result reports when a budget is too small.
