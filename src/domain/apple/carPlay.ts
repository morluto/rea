import { z } from "zod";
import { asRecord } from "../../kernel/isRecord.js";

/**
 * CarPlay declarations in an Apple app, from Apple's CarPlay Developer Guide:
 * the `UIApplicationSceneManifest` scene roles and support keys in Info.plist,
 * and the category entitlements in the signed binary. Both are static
 * declarations; neither establishes a runtime CarPlay session or the templates
 * an app presents. A `null` where a boolean is expected means the source
 * declared the key in a shape other than the Boolean Apple specifies, so the
 * declaration remains unknown rather than absent.
 */

/** CarPlay app categories an entitlement can declare. */
export const carPlayCategories = [
  "audio",
  "communication",
  "driving-task",
  "ev-charging",
  "fueling",
  "navigation",
  "parking",
  "public-safety",
  "quick-food-ordering",
  "video",
  "voice-based-conversation",
] as const;

export const carPlayCategorySchema = z.enum(carPlayCategories);

export type CarPlayCategory = (typeof carPlayCategories)[number];

/** Scene session roles a CarPlay app declares under `UISceneConfigurations`. */
export const carPlaySceneRoles = [
  "CPTemplateApplicationSceneSessionRoleApplication",
  "CPTemplateApplicationDashboardSceneSessionRoleApplication",
  "CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication",
] as const;

const carPlaySceneSchema = z.strictObject({
  role: z.enum(carPlaySceneRoles),
  configuration_name: z.string().nullable(),
  scene_class_name: z.string().nullable(),
  delegate_class_name: z.string().nullable(),
});

/** CarPlay facts projected from one decoded Info.plist value. */
export const carPlayInfoPlistSchema = z.strictObject({
  declared: z.boolean().nullable(),
  scenes: z.array(carPlaySceneSchema),
  supports_dashboard_navigation_scene: z.boolean().nullable(),
  supports_instrument_cluster_navigation_scene: z.boolean().nullable(),
  instrument_cluster_navigation_scene_options_declared: z.boolean().nullable(),
});

export type CarPlayInfoPlist = z.infer<typeof carPlayInfoPlistSchema>;
export type CarPlayScene = z.infer<typeof carPlaySceneSchema>;

/** One recognized CarPlay entitlement found in a signed binary. */
export const carPlayEntitlementEntrySchema = z.strictObject({
  entitlement: z.string(),
  category: carPlayCategorySchema,
  deprecated: z.boolean(),
  enabled: z.boolean().nullable(),
});

/** CarPlay facts projected from one decoded entitlements value. */
export const carPlayEntitlementsSchema = z.strictObject({
  status: z.enum(["observed", "unknown"]),
  entitlements: z.array(carPlayEntitlementEntrySchema),
  categories: z.array(carPlayCategorySchema),
  video_supported: z.boolean().nullable(),
});

export type CarPlayEntitlements = z.infer<typeof carPlayEntitlementsSchema>;
export type CarPlayEntitlementEntry = z.infer<
  typeof carPlayEntitlementEntrySchema
>;

interface CarPlayEntitlementSpec {
  readonly entitlement: string;
  readonly category: CarPlayCategory;
  readonly deprecated: boolean;
}

/** Apple's entitlement keys, in guide order, with the deprecated keys last. */
const CARPLAY_ENTITLEMENTS: readonly CarPlayEntitlementSpec[] = [
  {
    entitlement: "com.apple.developer.carplay-audio",
    category: "audio",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-communication",
    category: "communication",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-driving-task",
    category: "driving-task",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-charging",
    category: "ev-charging",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-fueling",
    category: "fueling",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-maps",
    category: "navigation",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-parking",
    category: "parking",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-public-safety",
    category: "public-safety",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-quick-ordering",
    category: "quick-food-ordering",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-video",
    category: "video",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-voice-based-conversation",
    category: "voice-based-conversation",
    deprecated: false,
  },
  {
    entitlement: "com.apple.developer.carplay-messaging",
    category: "communication",
    deprecated: true,
  },
  {
    entitlement: "com.apple.developer.carplay-calling",
    category: "communication",
    deprecated: true,
  },
  {
    entitlement: "com.apple.developer.playable-content",
    category: "audio",
    deprecated: true,
  },
];

/**
 * Project the CarPlay scene declaration from a decoded plist value. Scenes
 * can also be declared dynamically in code; absence here only means this
 * plist declares none.
 */
export const projectCarPlayInfoPlist = (value: unknown): CarPlayInfoPlist => {
  const root = asRecord(value);
  const noManifest: CarPlayInfoPlist = {
    declared: false,
    scenes: [],
    supports_dashboard_navigation_scene: false,
    supports_instrument_cluster_navigation_scene: false,
    instrument_cluster_navigation_scene_options_declared: false,
  };
  if (root === undefined || !Object.hasOwn(root, "UIApplicationSceneManifest"))
    return noManifest;
  const manifest = asRecord(root.UIApplicationSceneManifest);
  if (manifest === undefined)
    return {
      declared: null,
      scenes: [],
      supports_dashboard_navigation_scene: null,
      supports_instrument_cluster_navigation_scene: null,
      instrument_cluster_navigation_scene_options_declared: null,
    };
  const supportsDashboard = declaredBoolean(
    manifest,
    "CPSupportsDashboardNavigationScene",
  );
  const supportsInstrumentCluster = declaredBoolean(
    manifest,
    "CPSupportsInstrumentClusterNavigationScene",
  );
  const options = manifestOptions(
    manifest,
    "CPInstrumentClusterNavigationSceneOptions",
  );
  const configurations = asRecord(manifest.UISceneConfigurations);
  const scenes: CarPlayScene[] = [];
  if (configurations !== undefined) {
    for (const role of carPlaySceneRoles) {
      if (!Object.hasOwn(configurations, role)) continue;
      const declared = configurations[role];
      for (const entry of Array.isArray(declared) ? declared : [declared]) {
        const configuration = asRecord(entry);
        scenes.push({
          role,
          configuration_name:
            configuration === undefined
              ? null
              : stringField(configuration, "UISceneConfigurationName"),
          scene_class_name:
            configuration === undefined
              ? null
              : stringField(configuration, "UISceneClassName"),
          delegate_class_name:
            configuration === undefined
              ? null
              : stringField(configuration, "UISceneDelegateClassName"),
        });
      }
    }
  }
  const declared =
    scenes.length > 0 ||
    supportsDashboard === true ||
    supportsInstrumentCluster === true ||
    options === true
      ? true
      : supportsDashboard === null ||
          supportsInstrumentCluster === null ||
          options === null ||
          (Object.hasOwn(manifest, "UISceneConfigurations") &&
            configurations === undefined)
        ? null
        : false;
  return {
    declared,
    scenes,
    supports_dashboard_navigation_scene: supportsDashboard,
    supports_instrument_cluster_navigation_scene: supportsInstrumentCluster,
    instrument_cluster_navigation_scene_options_declared: options,
  };
};

/**
 * Project the CarPlay entitlements from a decoded entitlements value. A
 * non-record value was not observed (for example an unsigned slice), so it
 * stays `unknown` rather than reporting no CarPlay entitlements.
 */
export const projectCarPlayEntitlements = (
  value: unknown,
): CarPlayEntitlements => {
  const record = asRecord(value);
  if (record === undefined)
    return {
      status: "unknown",
      entitlements: [],
      categories: [],
      video_supported: null,
    };
  const entitlements: CarPlayEntitlementEntry[] = [];
  for (const spec of CARPLAY_ENTITLEMENTS) {
    if (!Object.hasOwn(record, spec.entitlement)) continue;
    const declared = record[spec.entitlement];
    entitlements.push({
      entitlement: spec.entitlement,
      category: spec.category,
      deprecated: spec.deprecated,
      enabled: declared === true ? true : declared === false ? false : null,
    });
  }
  const categories = carPlayCategories.filter((category) =>
    entitlements.some(
      (entry) => entry.category === category && entry.enabled === true,
    ),
  );
  return {
    status: "observed",
    entitlements,
    categories,
    video_supported: entitlements.some(
      (entry) => entry.category === "video" && entry.enabled === true,
    ),
  };
};

/** Absent is false; a Boolean is itself; any other shape stays unknown. */
const declaredBoolean = (
  record: Readonly<Record<string, unknown>>,
  key: string,
): boolean | null => {
  if (!Object.hasOwn(record, key)) return false;
  const value = record[key];
  return typeof value === "boolean" ? value : null;
};

/** The instrument-cluster options value is a dictionary when Apple defines it. */
const manifestOptions = (
  record: Readonly<Record<string, unknown>>,
  key: string,
): boolean | null => {
  if (!Object.hasOwn(record, key)) return false;
  return asRecord(record[key]) === undefined ? null : true;
};

const stringField = (
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | null => {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  return typeof value === "string" ? value : null;
};
