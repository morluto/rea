import { z } from "zod";
import { packetFieldsSchema } from "../domain/captures/packetCapture.js";
import { err, ok, type Result } from "../domain/result.js";
import { readTsharkJsonPackets } from "../domain/pcap/tsharkJsonPackets.js";

const packetsSchema = z.array(packetFieldsSchema);

export type PacketOutputFailure =
  | {
      readonly kind: "output";
      readonly reason: string;
      readonly cause?: unknown;
    }
  | { readonly kind: "expansion" };

export interface PacketOutputBudget {
  readonly outputBytes: number;
  readonly expansionBytes: number;
}

export const parsePacketOutput = async (
  text: string,
  packetLimit: number | null,
  budget: PacketOutputBudget,
): Promise<Result<z.infer<typeof packetsSchema>, PacketOutputFailure>> => {
  const read = await readTsharkJsonPackets(text, {
    maxBytes: budget.outputBytes,
    maxDecodedBytes: budget.expansionBytes,
    decodedBytes: 0,
  });
  if (!read.ok)
    switch (read.error.kind) {
      case "json-expansion":
        return err({ kind: "expansion" });
      case "json-bytes":
        return err({
          kind: "output",
          reason: "TShark output exceeds the selected producer output budget.",
        });
      case "malformed-json":
        return err({
          kind: "output",
          reason: "TShark emitted malformed JSON.",
          cause: read.error.cause,
        });
      case "malformed-packet":
        return err({ kind: "output", reason: `TShark ${read.error.reason}.` });
      case "cancelled":
        throw new Error("Packet output read observed no signal.");
    }
  const parsed = packetsSchema.safeParse(read.value);
  if (!parsed.success)
    return err({
      kind: "output",
      reason: "TShark packet fields do not match the selected-field shape.",
      cause: parsed.error,
    });
  let previous = 0n;
  for (const packet of parsed.data) {
    const frame = BigInt(packet["frame.number"][0]);
    if (frame <= previous)
      return err({
        kind: "output",
        reason: "TShark returned unordered frames.",
      });
    if (packetLimit !== null && frame > BigInt(packetLimit))
      return err({
        kind: "output",
        reason:
          "TShark returned a frame beyond the selected input packet limit.",
      });
    previous = frame;
  }
  return ok(parsed.data);
};
