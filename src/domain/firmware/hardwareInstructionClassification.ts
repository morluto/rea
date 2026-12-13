import type {
  HardwareChannelCategory,
  HardwareChannelDirection,
  HardwareTargetBasis,
} from "./hardwareInstructionChannels.js";

export interface ClassifiedInstruction {
  readonly mnemonic: string;
  readonly category: HardwareChannelCategory;
  readonly direction: HardwareChannelDirection;
  readonly target: string | null;
  readonly target_description: string | null;
  readonly target_basis: HardwareTargetBasis;
}

export type FixedInstructionTable = Readonly<
  Record<
    string,
    { readonly category: HardwareChannelCategory; readonly description: string }
  >
>;

/** Project a control instruction without a separate target. */
export const untargetedControl = (
  mnemonic: string,
  category: HardwareChannelCategory,
  description: string,
): ClassifiedInstruction => ({
  mnemonic,
  category,
  direction: "control",
  target: null,
  target_description: description,
  target_basis: "not_applicable",
});
