export interface FixtureTool {
  readonly variable?: string;
  readonly fallback: string;
}

export declare const FIXTURE_TOOLS: Readonly<Record<string, FixtureTool>>;

export declare function fixtureCommand(tool: FixtureTool): string;

export declare function requireLaneToolchain(lane: string): Promise<void>;
