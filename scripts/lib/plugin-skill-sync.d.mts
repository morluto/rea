export function collectRelativeFilePaths(
  directory: string,
  codePrefix?: string | undefined,
  prefix?: string | undefined,
): Promise<string[] | null>;

export function syncBundledPluginSkill(options: {
  readonly root?: string | undefined;
  readonly sourceSkillPath: string;
  readonly outputSkillPath: string;
  readonly pluginLabel: string;
  readonly codePrefix: string;
  readonly generateCommand: string;
  readonly check?: boolean | undefined;
}): Promise<void>;

export function runSkillSyncCli(options: {
  readonly argv?: readonly string[] | undefined;
  readonly sync: (options?: {
    readonly root?: string | undefined;
    readonly check?: boolean | undefined;
  }) => Promise<void>;
}): Promise<void>;
