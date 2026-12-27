import type { JsonValue } from "../../src/domain/jsonValue.js";

export const FAKE_HOPPER_REPLIES: Readonly<
  Record<string, (params?: Readonly<Record<string, JsonValue>>) => JsonValue>
>;
export function fakeHopperReply(
  method: string,
  params?: Readonly<Record<string, JsonValue>>,
): JsonValue | undefined;

export const FAKE_HOPPER_REPLY_METHODS: readonly string[];
