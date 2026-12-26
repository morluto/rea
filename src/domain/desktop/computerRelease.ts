export type ComputerRelease =
  | {
      readonly verified: true;
      readonly teardown: "agentenv" | "container_label";
    }
  | {
      readonly verified: false;
      readonly reason: string;
      readonly resources: readonly string[];
    };
