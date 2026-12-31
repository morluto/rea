# Maven POM and Gradle module metadata

`inspect_maven_gradle_metadata` / `inspect-maven-gradle-metadata` reports the
coordinates, dependency declarations, BOM or platform notes, and unresolved
property or parent references written in one selected local Maven `pom.xml` or
Gradle `.module` file. It reads the file without running Maven or Gradle,
resolving a dependency tree, or contacting a repository.

```bash
rea inspect-maven-gradle-metadata /absolute/path/to/pom.xml --json
rea inspect-maven-gradle-metadata /absolute/path/to/demo-1.2.3.module --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_maven_gradle_metadata",
  "arguments": { "path": "/artifacts/pom.xml" }
}
```

REA classifies files by their content. A Maven `<project>` uses a Maven POM
namespace or legacy unqualified elements. REA reads the 4.0.0 and
[4.1.0](https://maven.apache.org/whatsnewinmaven4.html) POM models. It also
reads `https://maven.apache.org/POM/4.0.0`, which Leiningen and some Maven
projects write. A project in another `http://` or `https://`
`maven.apache.org/POM/` model namespace is `unsupported_target`, and so is a
project in a Maven POM namespace whose `modelVersion` names another model. A
legacy unqualified project that declares another `modelVersion` is read with
the 4.0.0 model rules. REA reads structural
declarations in the project's namespace. REA reads POMs in UTF-8 and
UTF-16 with a byte order mark. Without a byte order mark, UTF-16 requires
an XML declaration of `UTF-16LE` or `UTF-16BE` that matches the bytes.
REA also reads ISO-8859-1 when the XML declaration specifies it. Other
declared encodings return `unsupported_target`.

A Gradle metadata object starts with `formatVersion`.
Version `1.1` can omit `component` and `variants`. For other revisions, REA
also requires a `component` object or `variants` array as format evidence.
[Gradle Module Metadata 1.1 specification](https://github.com/gradle/gradle/blob/v9.2.1/platforms/documentation/docs/src/docs/design/gradle-module-metadata-latest-specification.md#contents)

`inspect-artifact` recognizes a Maven POM by its XML project element and
suggests `inspect_maven_gradle_metadata` even if the file has been renamed.
For a project without a Maven namespace, the reader checks for a direct
`modelVersion` or `artifactId` child.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.
Its parameters retain caller-selected controls. An omitted `max_file_bytes`
uses the default for execution and stays out of the parameters; an explicitly
selected default remains recorded.

`coordinates` holds `group_id`, `artifact_id`, `version`, and `packaging` as
spelled. Missing project coordinates stay `null`. A `${property}` spelling is
kept as written and listed in `unresolved`; this reader does not interpolate
properties or inherit parent or BOM values. POM text goes through XML
end-of-line handling, as Maven's reader applies it: CRLF and lone CR read as LF.
POM coordinates, `modelVersion`, parent fields, dependency fields, and
property values use Maven's trimming rules, retaining non-ASCII characters at
their edges. Coordinate, `modelVersion`, parent, dependency and property values
can contain text and CDATA. For example,
`<version>1<![CDATA[2]]></version>` yields `coordinates.version` of `"12"`.
A nested element such as `<version>1<ignored/>2</version>` makes the POM
malformed even though the XML is well formed.
`inspect-maven-gradle-metadata --json` returns `unsupported_target`
with `details.failure_kind` set to
`malformed`. The `file-snapshot-hash` in `details.partial_observation`
identifies the rejected file by path, byte count and SHA-256.

When a parent is declared, omitted project group/version fields point to the
parent as possible sources. An omitted project `artifactId` is a missing child
coordinate: [only group/version coordinates may be inherited](https://maven.apache.org/pom.html#Maven_Coordinates).

For a POM, `parent` records the declared parent coordinates and `relative_path`
when present. `relative_path_declared` distinguishes an empty `<relativePath/>`,
which disables Maven's local parent lookup, from an omitted tag. `properties`
lists each child of `<properties>` as its written qualified name and value.
Prefixes remain part of the key: `a:revision` and `b:revision` stay distinct
even when both prefixes bind to the same XML namespace URI, and match the
spelling kept in `${a:revision}` and `${b:revision}` references. URL userinfo
credentials in a property value are removed and `value_credentials_redacted`
is `true`; when the credential span cannot be located, `value` is `null`.
`dependencies` comes from the project's `<dependencies>` list.
`dependency_management` comes from `<dependencyManagement>`. A managed
dependency with `type` `pom` and `scope` `import` is a BOM import
(`bom_import: true`). Maven 4 also imports a managed dependency with `type`
`bom`, whatever its scope. REA marks that row as a BOM import only in a 4.1.0
model POM, which Maven 3 cannot build. In a 4.0.0 model POM, such a row stays
`bom_import: false`, as Maven 3 reads it, and no limitation is added. The model
version is `modelVersion` when declared, otherwise the namespace version. Each
row keeps scope, type, optional, classifier, and exclusions as present.
`optional` is the interpreted boolean and `optional_spelling` keeps the text as
written, so a `${property}` value stays visible and is listed in `unresolved`
with `field` `optional`.
`version_kind` is `literal`, `range`, `dynamic`, `property`, or `missing`.
For Gradle, a trailing `+` marks a dynamic selector. For example,
`1.+` reports `dynamic`, while `+1` reports `literal`. A selector starting
with `latest.` such as `latest.release` also reports `dynamic`. In a Maven
POM, both `1.+` and `latest.release` report `literal`. The exact uppercase
[Maven selectors](https://maven.apache.org/ref/3.9.11/maven-resolver-provider/xref/org/apache/maven/repository/internal/DefaultVersionResolver.html#L156)
`LATEST` and `RELEASE` report `dynamic` in a POM and `literal` in Gradle
module metadata. A version such as `1.2.RELEASE` remains `literal`. Property
references take precedence in both formats, so `${major}.+` reports `property`.

For Gradle module metadata, `gradle` records `format_version`,
`created_by_gradle`, and each variant's name, `org.gradle.category`,
`org.gradle.usage`, `available-at` coordinates as spelled, and declared
dependency and constraint counts. Nonempty variant names retain their exact
spelling and identify their dependency and constraint rows. Duplicate names
fail as malformed metadata (see below). Variant dependencies are `origin`
`variant-dependencies`; `dependencyConstraints` are `origin`
`variant-constraints`. Rich versions keep `requires`, `prefers`, `strictly`,
and `rejects`. When present, Gradle group and module coordinates and the
version in `component` or `available-at` must be strings. Other JSON types,
including explicit `null`, are malformed. Omitted coordinates remain `null`.

When a dependency selects a specific artifact, Gradle records the selection
in `thirdPartyCompatibility.artifactSelector`. REA copies the selector's
`classifier` and `type` to the dependency row as written, corresponding to
`<classifier>` and `<type>` in a POM. The selector must be an object. The
`classifier` and `type` must be strings when present.

Before merging apparent duplicates in `normalized_result.dependencies`,
compare `classifier` and `type` even within one variant. For example,
`rea inspect-maven-gradle-metadata demo.module --json` can report two
`runtimeElements` rows for `org.lwjgl:lwjgl:3.3.3` with type `jar`.
The classifiers `natives-linux` and `natives-macos-arm64` distinguish
two platform requests. Removing both artifact selectors leaves two
rows with `null` in both fields. The row count alone cannot tell you
how many different artifacts the declarations request.

A dependency can also select a variant by capability, for example a
library's test fixtures or the build of a plugin for one Gradle version.
REA copies `requestedCapabilities` to the dependency row as
`requested_capabilities`, and a variant's own `capabilities` to its entry in
`gradle.variants`. Each entry has `group`, `name` and `version`. The version
is `null` when the file omits it, as a request without a version does. Compare
these fields before merging rows with the same coordinates.

For example, the `gradle70ApiElements` variant in
`kotlin-gradle-plugin-1.7.20.module` declares
`org.jetbrains.kotlin:kotlin-gradle-plugin-api:1.7.20` twice. One row requests
the capability `kotlin-gradle-plugin-api-gradle70`. The other row has no
`requested_capabilities`. All their other fields are equal.

When a variant or a dependency lacks the field, the file declares no
capabilities for it. Gradle then uses the coordinates of the variant's module,
or of the requested module, as the implicit capability. Constraint rows never
carry the field, because Gradle does not read capabilities from a constraint.
Older Evidence also omits both fields, without saying whether the file declared
any.

Both lists must be arrays of objects. The `group`, `name` and `version` of an
entry must be strings when present, and `version` may also be `null`.

The same string requirement applies to `createdBy.gradle.version`,
`available-at.url`, `org.gradle.category` and `org.gradle.usage`. Other
variant attributes are not interpreted.
A variant whose category is `platform` or `enforced-platform`
marks its constraints `platform: true`. When a dependency declares its own
`org.gradle.category`, its row preserves that value as `requested_category`.
For example, a library variant can request a BOM with category `platform`.
`available-at` is not fetched. URL
userinfo credentials in `available_at.url` are removed and
`url_credentials_redacted` is `true`; when the credential span cannot be
located, `url` is `null`.

A Gradle publication can declare the same component coordinates in several
`.module` files. For example, a platform-specific file can point back to the
root publication through `component.url`. REA records that spelling in
`gradle.component_metadata.url` and applies the same transport credential
redaction as for variant links. It reads only the selected file.
`component_metadata: null` means the component object omitted its URL.
An absent field means the location was unreported, including in older Evidence.

For unfamiliar Gradle format versions with a recognizable metadata structure,
REA interprets familiar fields using the 1.1 rules and reports the limitation.
Complete byte coverage means the whole file was examined. Declarations specific
to an unfamiliar format version may still be unreported.

`unresolved` lists property references from the declarations REA reads,
including coordinates, packaging and each dependency's version, scope,
type, classifier and optional, plus missing
coordinates that a parent would normally supply and other missing coordinates. These are explicit
unknowns, not guesses.

### Check whether a missing dependency moved into a Maven profile

Suppose a POM with literal project coordinates declares one dependency,
`org.example:demo`, with version `${demo.version}`. At project level,
the dependency appears in `dependencies` and its version produces an
`unresolved` row with `owner: "dependency"`, `index: 0` and `field: "version"`.

Move that declaration into a profile with `<activeByDefault>true</activeByDefault>`
and both lists can be empty while `coverage.status` remains `complete`.
When comparing revisions, check `limitations` for unread profiles and
inspect the original `<profile>` blocks before concluding that a dependency
was removed or its version resolved.

### Read a Gradle rich version

For a dependency or constraint, REA fills `version` from the first
non-null field among `requires`, `strictly` and `prefers`, in that order.
`version_kind` describes that one string. Check `gradle_version` for the
full declaration before comparing two dependencies.

`unresolved` includes property references in all three selectors and in
every `rejects` entry, even when the displayed version is literal. Repeating
the same property across selectors in one row produces one `version` record.
A constraint that mentions it again gets its own record.

For example, a row with `requires: "1.+"`, `strictly: "[1,2)"` and
`prefers: "1.4"` reports `version: "1.+"` and `version_kind: "dynamic"`.
Omitting `requires` makes the displayed version the range `[1,2)`. This
display order does not predict which version Gradle will select.

A row declaring only `rejects: ["1.5"]` reports `version_kind: "missing"`
and a missing version in `unresolved`. The rejected version remains in
`gradle_version.rejects`.

### Locating an unresolved Gradle version

For an `unresolved` entry with `owner: "variant"`, `index` counts rows from
zero across all variants, including rows with fully specified versions.
Walk `gradle.variants` in order. For each variant, take the next
`dependency_count` rows from `dependencies`, then the next `constraint_count`
rows from `dependency_management`.

For example, suppose `api` declares one dependency and one constraint, and
`runtime` declares one dependency. A missing version at index 2 belongs to
the second dependency.

| `index` | Variant   | Report row                 |
| ------- | --------- | -------------------------- |
| 0       | `api`     | `dependencies[0]`          |
| 1       | `api`     | `dependency_management[0]` |
| 2       | `runtime` | `dependencies[1]`          |

## Limits and failures

The selected file is limited to 1 MiB by default (16 MiB maximum). Exceeding
the budget fails without partial success. Malformed XML or JSON is also
`unsupported_target`, with `details.failure_kind` set to `malformed`. A
well-formed document that is not a Maven project or Gradle module metadata file
is `unsupported_target` with `details.failure_kind` set to `unsupported`. Document type declarations are
unsupported. External entities are not resolved.

A POM is counted as a stream before its document tree is built. Report
expansion is bounded by `report_limits` fields (CLI `--report-limits` JSON),
each counted before its report records are built: `xml_nodes` (1,048,576 XML
nodes: elements, attributes, text, CDATA, comments and processing
instructions), `dependency_rows` (65,536 dependency and constraint rows),
`variants` (4,096 Gradle variants), `exclusions` (65,536 dependency exclusions
summed over every row), `capabilities` (65,536 Gradle variant capabilities and
dependency capability requests), `rejected_versions` (65,536 Gradle version rejection
entries across dependencies and constraints), `unresolved_records` (65,536 property-reference and
coordinate-gap records) and `repeated_variant_name_chars` (4,194,304 UTF-16
code units of variant names repeated across dependency and constraint rows).
A refusal reports the field, its effective value and range in `details.limit`;
raise it on the next call. Repeated references within one field are
deduplicated in source order; the same spelling in different fields or rows
remains separate evidence. These report allowances are separate from the
selected file-read budget; raising `max_file_bytes` does not raise them.

POM profiles, when present, stay unread and unactivated. Declared repositories
stay unread and are not contacted. Packaging is not defaulted to `jar` when
omitted. Modules, 4.1.0 `subprojects`, and the 4.1.0 `root` attribute are not
reported. Maven 4 can fill omitted parent coordinates from the POM at the
parent's `relativePath`, whatever the model version. In a 4.1.0 model POM, it
can also infer an omitted parent version and omitted dependency and managed
dependency group IDs and versions from other projects in the build. REA does
not apply that inference, and those omissions stay in `unresolved`. The result
for a 4.1.0 model POM states this limitation. For any POM with a parent, the
result states that the parent POM was not read. Gradle variant attributes other
than category and usage are not decoded.

Complete coverage means the selected document was read. It does not establish
a resolved dependency tree, a repository fetch, or that Maven or Gradle would
select the same versions.
