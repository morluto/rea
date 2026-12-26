.set noreorder
.text
.align 2
.globl rea_psp_probe
.type rea_psp_probe, @function
.ent rea_psp_probe
rea_psp_probe:
  addiu $v0, $zero, 0x1234
  bitrev $v0, $v0
  jr $ra
  nop
.end rea_psp_probe
.size rea_psp_probe, .-rea_psp_probe

.align 2
.globl rea_psp_vfpu_probe
.type rea_psp_vfpu_probe, @function
.ent rea_psp_vfpu_probe
rea_psp_vfpu_probe:
  .word 0xd8800000
  .word 0xd8a40000
  .word 0xdc0000e4
  .word 0xdd0000e4
  .word 0xde000000
  .word 0x60048090
  .word 0xf8d00000
  .word 0xdc0000c6
  .word 0x60048090
  .word 0xf8d00010
  .word 0x60048090
  .word 0xf8d00020
  jr $ra
  nop
.end rea_psp_vfpu_probe
.size rea_psp_vfpu_probe, .-rea_psp_vfpu_probe
