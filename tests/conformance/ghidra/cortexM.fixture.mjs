const CORTEX_M0_CODE =
  "10b5072000f007f80a2802d10349086810bd002010bd03307047c046";

export const cortexM0Fixture = (base, prefix = 0) => {
  const bytes = Buffer.alloc(prefix + 100);
  bytes.writeUInt32LE(0x20001000, prefix);
  bytes.writeUInt32LE(base + prefix + 0x41, prefix + 4);
  Buffer.from(CORTEX_M0_CODE, "hex").copy(bytes, prefix + 0x40);
  bytes.writeUInt32LE(base + prefix + 0x60, prefix + 0x5c);
  bytes.writeUInt32LE(42, prefix + 0x60);
  return bytes;
};

export const CORTEX_M0_SOURCE = {
  triple: "thumbv6m-none-eabi",
  codeOffset: 0x40,
  code: CORTEX_M0_CODE,
  source: `
  .syntax unified
  .thumb
  .text
  push {r4, lr}
  movs r0, #7
  bl add_three
  cmp r0, #10
  bne mismatch
  ldr r1, literal
  ldr r0, [r1]
  pop {r4, pc}
mismatch:
  movs r0, #0
  pop {r4, pc}
add_three:
  adds r0, #3
  bx lr
  .short 0x46c0
literal:
`,
};

const codeImage = (base, stackPointer, code, size) => {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32LE(stackPointer, 0);
  bytes.writeUInt32LE(base + 0x41, 4);
  Buffer.from(code, "hex").copy(bytes, 0x40);
  return bytes;
};

const V8M_MSPLIM_CODE = "41f20000c2f2000080f30a887047";

export const v8mMsplimFixture = (base) =>
  codeImage(base, 0x20002000, V8M_MSPLIM_CODE, 0x50);

export const V8M_MSPLIM_SOURCE = {
  triple: "thumbv8m.main-none-eabi",
  codeOffset: 0x40,
  code: V8M_MSPLIM_CODE,
  source: `
  .syntax unified
  .thumb
  .text
  movw r0, #0x1000
  movt r0, #0x2000
  msr MSPLIM, r0
  bx lr
`,
};

const THUMB2_CODE = "45f27860c1f23420d0f80011002908bf012102b1891808467047";

export const thumb2Fixture = (base) =>
  codeImage(base, 0x20003000, THUMB2_CODE, 0x60);

export const THUMB2_SOURCE = {
  triple: "thumbv7m-none-eabi",
  codeOffset: 0x40,
  code: THUMB2_CODE,
  source: `
  .syntax unified
  .thumb
  .text
  movw r0, #0x5678
  movt r0, #0x1234
  ldr.w r1, [r0, #0x100]
  cmp r1, #0
  it eq
  moveq r1, #1
  cbz r2, skip
  adds r1, r1, r2
skip:
  mov r0, r1
  bx lr
`,
};

const V8M_BASELINE_CODE = "41f20000c2f2000009b1b0fbf1f07047";

export const v8mBaselineFixture = (base) =>
  codeImage(base, 0x20004000, V8M_BASELINE_CODE, 0x50);

export const V8M_BASELINE_SOURCE = {
  triple: "thumbv8m.base-none-eabi",
  codeOffset: 0x40,
  code: V8M_BASELINE_CODE,
  source: `
  .syntax unified
  .thumb
  .text
  movw r0, #0x1000
  movt r0, #0x2000
  cbz r1, done
  udiv r0, r0, r1
done:
  bx lr
`,
};

const CORTEX_M55_CODE =
  "10b50020042141f009c892ed001f21f001e883ed001f01300ff009c810bd";

export const cortexM55Fixture = (base) =>
  codeImage(base, 0x20005000, CORTEX_M55_CODE, 0x60);

export const CORTEX_M55_SOURCE = {
  triple: "thumbv8.1m.main-none-eabi",
  cpu: "cortex-m55",
  floatAbi: "hard",
  codeOffset: 0x40,
  code: CORTEX_M55_CODE,
  source: `
  .syntax unified
  .thumb
  .text
  push {r4, lr}
  movs r0, #0
  movs r1, #4
  wls lr, r1, done
loop:
  vldrw.u32 q0, [r2]
  vctp.32 r1
  vstrw.32 q0, [r3]
  adds r0, #1
  le lr, loop
done:
  pop {r4, pc}
`,
};

const REFERENCED_FUNCTIONS_BASE = 0x08000000;
const REFERENCED_FUNCTIONS_CODE =
  "10b5054b1a68904700f048f80349bde8104000f03fb800bfe00000080d0100080130" +
  "704710b500f002f8023010bd8000704701280ad801a353f820f08500000889000008" +
  "07207047092070470020704701280dd801a353f820f000bfa9000008ad000008b500" +
  "00080520704706207047042070470830704710b5012806d8dfe800f00103012010bd" +
  "022010bd032010bd0320704710b5fff7caff10bd0020704761000008010000006500" +
  "0008020000007300000803000000b9000008040000009100000805000000d0000008" +
  "0020704700";

export const referencedFunctionsFixture = () =>
  codeImage(
    REFERENCED_FUNCTIONS_BASE,
    0x20006000,
    REFERENCED_FUNCTIONS_CODE,
    0x40 + REFERENCED_FUNCTIONS_CODE.length / 2,
  );

export const REFERENCED_FUNCTIONS_SOURCE = {
  triple: "thumbv7em-none-eabi",
  codeOffset: 0x40,
  code: REFERENCED_FUNCTIONS_CODE,
  source: `
  .syntax unified
  .thumb
  .text
image:
  push {r4, lr}
  ldr r3, handlers_address
  ldr r2, [r3]
  blx r2
  bl last
  ldr r1, text_address
  pop.w {r4, lr}
  b.w finish
  .p2align 2
handlers_address:
  .word handlers - image + 0x08000040
text_address:
  .word text - image + 0x08000040
on_start:
  adds r0, #1
  bx lr
on_event:
  push {r4, lr}
  bl scale
  adds r0, #2
  pop {r4, pc}
scale:
  lsls r0, r0, #2
  bx lr
dispatch:
  cmp r0, #1
  bhi no_case
  adr r3, cases
  ldr.w pc, [r3, r0, lsl #2]
  .p2align 2
cases:
  .word case_zero - image + 0x08000041
  .word case_one - image + 0x08000041
case_zero:
  movs r0, #7
  bx lr
case_one:
  movs r0, #9
  bx lr
no_case:
  movs r0, #0
  bx lr
  .p2align 2
choose:
  cmp r0, #1
  bhi no_choice
  adr r3, choices
  ldr.w pc, [r3, r0, lsl #2]
  .p2align 2
choices:
  .word choice_zero - image + 0x08000041
  .word choice_one - image + 0x08000041
  .word on_idle - image + 0x08000041
choice_zero:
  movs r0, #5
  bx lr
choice_one:
  movs r0, #6
  bx lr
no_choice:
  movs r0, #4
  bx lr
on_idle:
  adds r0, #8
  bx lr
branching:
  push {r4, lr}
  cmp r0, #1
  bhi past_branches
  tbb [pc, r0]
branches:
  .byte (first_branch - branches) / 2
  .byte (second_branch - branches) / 2
first_branch:
  movs r0, #1
  pop {r4, pc}
second_branch:
  movs r0, #2
  pop {r4, pc}
past_branches:
  movs r0, #3
  pop {r4, pc}
constant:
  .short 0x2003
  .short 0x4770
finish:
  push {r4, lr}
  bl scale
  pop {r4, pc}
last:
  movs r0, #0
  bx lr
  .p2align 2
handlers:
  .word on_start - image + 0x08000041
  .word 1
  .word on_event - image + 0x08000041
  .word 2
  .word dispatch - image + 0x08000041
  .word 3
  .word branching - image + 0x08000041
  .word 4
  .word choose - image + 0x08000041
  .word 5
  .word constant - image + 0x08000040
  .byte 0
text:
  .asciz " pG"
`,
};
