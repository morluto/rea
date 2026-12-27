import { BinaryFormatFailure } from "../binaryContainer.js";
import type { NetTraceExceptionPayload } from "./netTrace.js";
import type { NetTraceCursor } from "./netTraceStream.js";

export function* readNetTraceException(
  cursor: NetTraceCursor,
  pointerBytes: number,
): Generator<void, NetTraceExceptionPayload> {
  if (pointerBytes !== 4 && pointerBytes !== 8)
    return { status: "unsupported-pointer-width" };

  try {
    const type = yield* cursor.utf16Span();
    const message = yield* cursor.utf16Span();
    const pointer = pointerBytes === 4 ? cursor.u32() : cursor.u64();
    const hresult = cursor.u32();
    const flags = cursor.u16();
    const instance = cursor.u16();
    if (cursor.at !== cursor.end) return { status: "malformed" };
    const { bytes } = cursor.reading;
    return {
      status: "decoded",
      exception_type: bytes.toString("utf16le", type.start, type.end),
      exception_message: bytes.toString("utf16le", message.start, message.end),
      instruction_pointer: `0x${pointer.toString(16)}`,
      hresult: `0x${hresult.toString(16)}`,
      flags,
      clr_instance_id: instance,
    };
  } catch (failure: unknown) {
    if (!(failure instanceof BinaryFormatFailure)) throw failure;
    return {
      status: failure.failure.kind === "truncated" ? "truncated" : "malformed",
    };
  }
}
