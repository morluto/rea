import { expect, it } from "vitest";
import {
  jarClassSelectionSchema,
  selectJarClassMembers,
  type JarDirectoryMember,
} from "./jarClassSelection.js";

const BASE = "app/Main.class";
const versioned = (release: string, entry = BASE) =>
  `META-INF/versions/${release}/${entry}`;
const OVERRIDE = versioned("11");

const file = (storedName: string, id = storedName): JarDirectoryMember => ({
  id,
  storedName,
  regularFile: true,
});

const select = (
  members: readonly JarDirectoryMember[],
  names: string | string[],
  release: number,
  multiRelease: boolean | null = true,
) => {
  const result = selectJarClassMembers(members, multiRelease, {
    internal_name: names,
    java_release: release,
  });
  return result.ok ? result.value.map(({ member }) => member.id) : result.error;
};

const RELEASES = [
  file(BASE),
  file("app/Main$Options.class"),
  file(OVERRIDE),
  file(versioned("9", "app/Main.class/")),
  file(versioned("17")),
  file(versioned("016")),
  file(versioned("17", "app/Stored.class")),
];

it.each([
  [8, BASE],
  [9, BASE],
  [10, BASE],
  [11, OVERRIDE],
  [16, OVERRIDE],
  [17, versioned("17")],
])("selects the effective class file for Java %i", (release, expected) => {
  expect(select(RELEASES, "app/Main", release)).toEqual([expected]);
  expect(select(RELEASES, "app/Main", release, false)).toEqual([BASE]);
});

it("selects several classes in request order", () => {
  expect(
    select(RELEASES, ["app/Main", "app/Stored", "app/Main$Options"], 21),
  ).toEqual([
    versioned("17"),
    versioned("17", "app/Stored.class"),
    "app/Main$Options.class",
  ]);
});

const FILES = [file(BASE), file(OVERRIDE)];

it.each([
  {
    name: "a missing companion",
    names: ["app/Main", "app/Missing"],
    error: /no effective JAR entry .*\(app\/Missing\.class\)/u,
  },
  {
    name: "two names selecting the same file",
    names: ["app/Main", "META-INF/versions/11/app/Main"],
    error: /same JAR entry/u,
  },
  {
    name: "an unresolved manifest",
    multiRelease: null,
    error: /manifest decision is unresolved/u,
  },
  {
    name: "a version-only candidate under an unresolved manifest",
    members: [file(OVERRIDE)],
    multiRelease: null,
    error: /manifest decision is unresolved/u,
  },
  {
    name: "a missing companion under an unresolved manifest",
    members: [...FILES, file(versioned("17", "app/Missing.class"))],
    names: ["app/Main", "app/Missing"],
    multiRelease: null,
    error: /no effective JAR entry .*\(app\/Missing\.class\)/u,
  },
  {
    name: "a symlink override",
    members: [file(BASE), { ...file(OVERRIDE), regularFile: false }],
    error: /not a regular file/u,
  },
  {
    name: "a duplicate override",
    members: [...FILES, file(OVERRIDE, "duplicate")],
    error: /duplicate occurrences/u,
  },
])(
  "refuses $name",
  ({ members = FILES, names = "app/Main", multiRelease = true, error }) => {
    expect(select(members, names, 11, multiRelease)).toMatch(error);
  },
);

it("keeps the base class for Java 8 when the manifest is unresolved", () => {
  expect(select(FILES, "app/Main", 8, null)).toEqual([BASE]);
});

it.each([
  "",
  "app.Main",
  "app/Main.class",
  "app//Main",
  "/Main",
  "app/",
  "app\\Main",
  "[Lapp/Main",
  "app/Main;",
  "app/\0",
  "app/\ud800",
])("rejects the class name %j with an example of a valid one", (name) => {
  const parsed = jarClassSelectionSchema.safeParse({
    internal_name: name,
    java_release: 17,
  });
  expect(parsed.error?.issues).toMatchObject([
    {
      path: ["internal_name"],
      message: expect.stringContaining("app/Main"),
    },
  ]);
});

it.each([{ names: [] }, { names: ["app/Main", "app/Main"] }])(
  "rejects the class name list $names",
  ({ names }) => {
    const parsed = jarClassSelectionSchema.safeParse({
      internal_name: names,
      java_release: 17,
    });
    expect(parsed.error?.issues).toMatchObject([{ path: ["internal_name"] }]);
  },
);
