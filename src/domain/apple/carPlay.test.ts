import { describe, expect, it } from "vitest";

import {
  carPlayEntitlementsSchema,
  carPlayInfoPlistSchema,
  projectCarPlayEntitlements,
  projectCarPlayInfoPlist,
} from "./carPlay.js";

const carPlayManifest = {
  UIApplicationSceneManifest: {
    CPSupportsDashboardNavigationScene: true,
    CPSupportsInstrumentClusterNavigationScene: true,
    UIApplicationSupportsMultipleScenes: true,
    UISceneConfigurations: {
      UIWindowSceneSessionRoleApplication: [
        {
          UISceneClassName: "UIWindowScene",
          UISceneConfigurationName: "Phone",
          UISceneDelegateClassName: "PhoneSceneDelegate",
        },
      ],
      CPTemplateApplicationSceneSessionRoleApplication: [
        {
          UISceneClassName: "CPTemplateApplicationScene",
          UISceneConfigurationName: "CarPlay",
          UISceneDelegateClassName: "MyCarPlaySceneDelegate",
        },
      ],
      CPTemplateApplicationDashboardSceneSessionRoleApplication: [
        {
          UISceneClassName: "CPTemplateApplicationDashboardScene",
          UISceneConfigurationName: "CarPlay-Dashboard",
          UISceneDelegateClassName: "MyCarPlayDashboardSceneDelegate",
        },
      ],
      CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication: [
        {
          UISceneClassName: "CPTemplateApplicationInstrumentClusterScene",
          UISceneConfigurationName: "CarPlay-Instrument-Cluster",
          UISceneDelegateClassName: "MyCarPlayInstrumentClusterSceneDelegate",
        },
      ],
    },
  },
};

describe("projectCarPlayInfoPlist", () => {
  it("projects every declared CarPlay scene and omits device scenes", () => {
    const projected = projectCarPlayInfoPlist(carPlayManifest);
    expect(carPlayInfoPlistSchema.parse(projected)).toEqual(projected);
    expect(projected).toEqual({
      declared: true,
      scenes: [
        {
          role: "CPTemplateApplicationSceneSessionRoleApplication",
          configuration_name: "CarPlay",
          scene_class_name: "CPTemplateApplicationScene",
          delegate_class_name: "MyCarPlaySceneDelegate",
        },
        {
          role: "CPTemplateApplicationDashboardSceneSessionRoleApplication",
          configuration_name: "CarPlay-Dashboard",
          scene_class_name: "CPTemplateApplicationDashboardScene",
          delegate_class_name: "MyCarPlayDashboardSceneDelegate",
        },
        {
          role: "CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication",
          configuration_name: "CarPlay-Instrument-Cluster",
          scene_class_name: "CPTemplateApplicationInstrumentClusterScene",
          delegate_class_name: "MyCarPlayInstrumentClusterSceneDelegate",
        },
      ],
      scenes_total: 3,
      scenes_truncated: false,
      supports_dashboard_navigation_scene: true,
      supports_instrument_cluster_navigation_scene: true,
      instrument_cluster_navigation_scene_options_declared: false,
    });
  });

  it("reports no declaration for a plist without a scene manifest", () => {
    for (const value of [
      {},
      { CFBundleExecutable: "Example" },
      ["not", "a", "dictionary"],
      "Example",
      null,
    ])
      expect(projectCarPlayInfoPlist(value)).toEqual({
        declared: false,
        scenes: [],
        scenes_total: 0,
        scenes_truncated: false,
        supports_dashboard_navigation_scene: false,
        supports_instrument_cluster_navigation_scene: false,
        instrument_cluster_navigation_scene_options_declared: false,
      });
  });

  it("keeps declared scenes that lack string fields, with null fields", () => {
    const projected = projectCarPlayInfoPlist({
      UIApplicationSceneManifest: {
        UISceneConfigurations: {
          CPTemplateApplicationSceneSessionRoleApplication: [
            { UISceneDelegateClassName: 42 },
            "not a configuration",
          ],
        },
      },
    });
    expect(projected.declared).toBe(true);
    expect(projected.scenes).toEqual([
      {
        role: "CPTemplateApplicationSceneSessionRoleApplication",
        configuration_name: null,
        scene_class_name: null,
        delegate_class_name: null,
      },
      {
        role: "CPTemplateApplicationSceneSessionRoleApplication",
        configuration_name: null,
        scene_class_name: null,
        delegate_class_name: null,
      },
    ]);
  });

  it("treats a single configuration dictionary as one declared scene", () => {
    const projected = projectCarPlayInfoPlist({
      UIApplicationSceneManifest: {
        UISceneConfigurations: {
          CPTemplateApplicationSceneSessionRoleApplication: {
            UISceneConfigurationName: "CarPlay",
            UISceneDelegateClassName: "MyCarPlaySceneDelegate",
          },
        },
      },
    });
    expect(projected.scenes).toEqual([
      {
        role: "CPTemplateApplicationSceneSessionRoleApplication",
        configuration_name: "CarPlay",
        scene_class_name: null,
        delegate_class_name: "MyCarPlaySceneDelegate",
      },
    ]);
  });

  it("keeps non-Boolean support values unknown instead of not declared", () => {
    const projected = projectCarPlayInfoPlist({
      UIApplicationSceneManifest: {
        CPSupportsDashboardNavigationScene: "YES",
        CPSupportsInstrumentClusterNavigationScene: 1,
        CPInstrumentClusterNavigationSceneOptions: "options",
      },
    });
    expect(projected).toEqual({
      declared: null,
      scenes: [],
      scenes_total: 0,
      scenes_truncated: false,
      supports_dashboard_navigation_scene: null,
      supports_instrument_cluster_navigation_scene: null,
      instrument_cluster_navigation_scene_options_declared: null,
    });
  });

  it("reports a manifest that is not a dictionary as unknown", () => {
    expect(
      projectCarPlayInfoPlist({ UIApplicationSceneManifest: "manifest" }),
    ).toEqual({
      declared: null,
      scenes: [],
      scenes_total: 0,
      scenes_truncated: false,
      supports_dashboard_navigation_scene: null,
      supports_instrument_cluster_navigation_scene: null,
      instrument_cluster_navigation_scene_options_declared: null,
    });
  });

  it("recognizes the instrument cluster options dictionary", () => {
    const projected = projectCarPlayInfoPlist({
      UIApplicationSceneManifest: {
        CPInstrumentClusterNavigationSceneOptions: {},
      },
    });
    expect(projected.declared).toBe(true);
    expect(projected.instrument_cluster_navigation_scene_options_declared).toBe(
      true,
    );
  });

  it("bounds retained scene records and counts the rest first", () => {
    const projected = projectCarPlayInfoPlist({
      UIApplicationSceneManifest: {
        UISceneConfigurations: {
          CPTemplateApplicationSceneSessionRoleApplication: Array.from(
            { length: 40 },
            () => 0,
          ),
        },
      },
    });
    expect(projected.declared).toBe(true);
    expect(projected.scenes).toHaveLength(32);
    expect(projected.scenes_total).toBe(40);
    expect(projected.scenes_truncated).toBe(true);
  });

  it("does not mistake projected scalar wrappers for dictionaries", () => {
    const dataWrapper = { $plist_type: "data", base64: "AA==" };
    const wrappedScalars = new WeakSet<object>([dataWrapper]);
    expect(
      projectCarPlayInfoPlist(
        { UIApplicationSceneManifest: dataWrapper },
        wrappedScalars,
      ),
    ).toMatchObject({ declared: null, scenes_total: 0 });
    expect(
      projectCarPlayInfoPlist(
        {
          UIApplicationSceneManifest: {
            CPInstrumentClusterNavigationSceneOptions: dataWrapper,
          },
        },
        wrappedScalars,
      ),
    ).toMatchObject({
      declared: null,
      instrument_cluster_navigation_scene_options_declared: null,
    });
  });
});

describe("projectCarPlayEntitlements", () => {
  it("detects a CarPlay video app from its entitlement", () => {
    const projected = projectCarPlayEntitlements({
      "com.apple.developer.carplay-video": true,
      "com.apple.security.app-sandbox": true,
    });
    expect(carPlayEntitlementsSchema.parse(projected)).toEqual(projected);
    expect(projected).toEqual({
      status: "observed",
      entitlements: [
        {
          entitlement: "com.apple.developer.carplay-video",
          category: "video",
          deprecated: false,
          enabled: true,
        },
      ],
      categories: ["video"],
      video_supported: true,
    });
  });

  it("lists current categories in guide order and marks deprecated keys", () => {
    const projected = projectCarPlayEntitlements({
      "com.apple.developer.playable-content": true,
      "com.apple.developer.carplay-maps": true,
      "com.apple.developer.carplay-calling": true,
      "com.apple.developer.carplay-audio": true,
      "com.apple.developer.carplay-charging": true,
      "com.apple.developer.carplay-fueling": true,
    });
    expect(projected.categories).toEqual([
      "audio",
      "communication",
      "ev-charging",
      "fueling",
      "navigation",
    ]);
    expect(projected.video_supported).toBe(false);
    expect(projected.entitlements).toEqual([
      {
        entitlement: "com.apple.developer.carplay-audio",
        category: "audio",
        deprecated: false,
        enabled: true,
      },
      {
        entitlement: "com.apple.developer.carplay-charging",
        category: "ev-charging",
        deprecated: false,
        enabled: true,
      },
      {
        entitlement: "com.apple.developer.carplay-fueling",
        category: "fueling",
        deprecated: false,
        enabled: true,
      },
      {
        entitlement: "com.apple.developer.carplay-maps",
        category: "navigation",
        deprecated: false,
        enabled: true,
      },
      {
        entitlement: "com.apple.developer.carplay-calling",
        category: "communication",
        deprecated: true,
        enabled: true,
      },
      {
        entitlement: "com.apple.developer.playable-content",
        category: "audio",
        deprecated: true,
        enabled: true,
      },
    ]);
  });

  it("does not count false or non-Boolean entitlement values as enabled", () => {
    const projected = projectCarPlayEntitlements({
      "com.apple.developer.carplay-video": false,
      "com.apple.developer.carplay-audio": 1,
      "com.apple.developer.carplay-maps": "true",
    });
    expect(projected.status).toBe("observed");
    expect(projected.categories).toEqual([]);
    expect(projected.video_supported).toBe(false);
    expect(projected.entitlements.map(({ enabled }) => enabled)).toEqual([
      null,
      null,
      false,
    ]);
  });

  it("reports unobserved entitlements as unknown, not as no CarPlay", () => {
    for (const value of [null, undefined, [], "entitlements"]) {
      const projected = projectCarPlayEntitlements(value);
      expect(carPlayEntitlementsSchema.parse(projected)).toEqual(projected);
      expect(projected).toEqual({
        status: "unknown",
        entitlements: [],
        categories: [],
        video_supported: null,
      });
    }
  });

  it("observes an empty entitlements dictionary as no CarPlay entitlement", () => {
    expect(projectCarPlayEntitlements({})).toEqual({
      status: "observed",
      entitlements: [],
      categories: [],
      video_supported: false,
    });
  });

  it("keeps video_supported unknown for a non-Boolean video entitlement", () => {
    const projected = projectCarPlayEntitlements({
      "com.apple.developer.carplay-video": 1,
    });
    expect(projected.entitlements).toEqual([
      {
        entitlement: "com.apple.developer.carplay-video",
        category: "video",
        deprecated: false,
        enabled: null,
      },
    ]);
    expect(projected.categories).toEqual([]);
    expect(projected.video_supported).toBeNull();
  });

  it("does not mistake a wrapped scalar for an entitlements dictionary", () => {
    const dataWrapper = { $plist_type: "data", base64: "AA==" };
    expect(
      projectCarPlayEntitlements(
        dataWrapper,
        new WeakSet<object>([dataWrapper]),
      ),
    ).toEqual({
      status: "unknown",
      entitlements: [],
      categories: [],
      video_supported: null,
    });
  });
});
