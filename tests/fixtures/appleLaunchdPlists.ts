export const appleLaunchdPlistCases = () =>
  [
    [
      "LaunchDaemons/Sample.app/Contents/Library/LaunchAgents/agent.plist",
      "agent",
    ],
    [
      "LaunchDaemons/Sample.app/Contents/Resources/LaunchDaemons/Nested.app/Contents/Library/LaunchAgents/nested.plist",
      "agent",
    ],
    [
      "LaunchAgents/Other.app/Contents/Library/LaunchDaemons/daemon.plist",
      "daemon",
    ],
    [
      "launchdaemons/Case.app/contents/library/launchagents/mixed.plist",
      "agent",
    ],
  ] as const;
