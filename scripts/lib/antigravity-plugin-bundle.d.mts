export const ANTIGRAVITY_PLUGIN_MANIFEST: string;
export const ANTIGRAVITY_PLUGIN_README: string;
export const ANTIGRAVITY_PLUGIN_MCP: string;
export const ANTIGRAVITY_PLUGIN_LAUNCHER: string;
export const ANTIGRAVITY_PLUGIN_AGENT: string;
export const ANTIGRAVITY_PLUGIN_SKILLS: string;

export function parseAgentFrontmatter(
  markdown: string,
): Record<string, unknown> | undefined;

export function antigravityPluginBundleIssues(options: {
  readonly packageVersion: string;
  readonly manifest: Record<string, unknown> | null;
  readonly mcpConfig: {
    readonly mcpServers?: {
      readonly rea?: {
        readonly command?: unknown;
        readonly args?: readonly unknown[];
        readonly timeoutSeconds?: unknown;
      };
    };
    readonly variables?: unknown;
  } | null;
  readonly rootFiles: readonly string[];
  readonly hasLogoFile: boolean;
  readonly hasReadmeFile: boolean;
  readonly readmeText?: string | undefined;
  readonly hasLauncherFile: boolean;
  readonly agentFrontmatter?: Record<string, unknown> | undefined;
}): string[];

export function syncAntigravityPluginSkill(options?: {
  readonly root?: string | undefined;
  readonly check?: boolean | undefined;
}): Promise<void>;

export function inspectAntigravityPluginBundle(root?: string): Promise<{
  readonly issues: string[];
  readonly manifest: Record<string, unknown>;
  readonly mcpConfig: Record<string, unknown>;
}>;
