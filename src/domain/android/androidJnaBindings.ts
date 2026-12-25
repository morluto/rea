import type { AndroidNativeDeclarations } from "./androidNativeDeclarations.js";

type Registration = AndroidNativeDeclarations["jna_registrations"][number];
type Declaration = AndroidNativeDeclarations["methods"][number];

export interface AndroidJnaClass {
  readonly mapping: Registration["mapping"];
  readonly library_names: string[];
  readonly other_name_sources: string[];
  readonly custom_options: boolean;
}

const UNREGISTERED: AndroidJnaClass = {
  mapping: "interface",
  library_names: [],
  other_name_sources: ["No Native.load call for this interface was found"],
  custom_options: false,
};

const UNREGISTERED_UNRESOLVED: AndroidJnaClass = {
  mapping: "interface",
  library_names: [],
  other_name_sources: [],
  custom_options: false,
};

export const androidJnaClasses = (
  registrations: readonly Registration[],
): ReadonlyMap<string, AndroidJnaClass> => {
  const classes = new Map<string, AndroidJnaClass>();
  for (const registration of registrations)
    for (const name of registration.class_names) {
      const previous = classes.get(name);
      const merged = (key: "library_names" | "other_name_sources") => [
        ...new Set([...(previous?.[key] ?? []), ...registration[key]]),
      ];
      classes.set(name, {
        mapping: registration.mapping,
        library_names: merged("library_names"),
        other_name_sources: merged("other_name_sources"),
        custom_options:
          registration.custom_options || previous?.custom_options === true,
      });
    }
  return classes;
};

export const androidJnaClassOf = (
  { class_name, declared_as }: Declaration,
  classes: ReadonlyMap<string, AndroidJnaClass>,
  hasUnresolvedInterface = false,
): AndroidJnaClass | undefined => {
  const registered = classes.get(class_name);
  if (declared_as === "jna-interface")
    return (
      registered ??
      (hasUnresolvedInterface ? UNREGISTERED_UNRESOLVED : UNREGISTERED)
    );
  return registered?.mapping === "direct" ? registered : undefined;
};

export const androidJnaSymbols = ({
  methods,
  jna_registrations,
}: AndroidNativeDeclarations): ReadonlySet<string> => {
  const classes = androidJnaClasses(jna_registrations);
  return new Set(
    methods
      .filter((method) => androidJnaClassOf(method, classes) !== undefined)
      .map(({ method_name }) => method_name),
  );
};

export const androidJnaUnresolvedClassUnknowns = (
  registrations: readonly Registration[],
  mapping: Registration["mapping"],
): string[] => {
  const call = mapping === "direct" ? "Native.register" : "Native.load";
  const target = mapping === "direct" ? "class" : "interface";
  return [
    ...new Set(
      registrations
        .filter((registration) => registration.mapping === mapping)
        .flatMap((registration) => registration.other_class_sources),
    ),
  ].map(
    (source) => `A JNA ${call} call could bind this ${target} from: ${source}.`,
  );
};

export const androidJnaLibraryFile = (name: string): string =>
  name.includes("/") || /.+\.so(?:\.|$)/u.test(name) ? name : `lib${name}.so`;
