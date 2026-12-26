.text
.p2align 2
.globl rea_ppc64_probe
.type rea_ppc64_probe, @function
rea_ppc64_probe:
    addi 3, 4, 0x1234
    cmpdi 0, 4, 0
    beq 0, .Lzero
    xxlor 0, 1, 2
    blr
.Lzero:
    li 3, 7
    blr
.size rea_ppc64_probe, .-rea_ppc64_probe
.section .note.GNU-stack,"",@progbits
