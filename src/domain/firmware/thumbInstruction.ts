export const thumbInstructionBytes = (firstHalfword: number): 2 | 4 =>
  firstHalfword >= 0xe800 ? 4 : 2;
