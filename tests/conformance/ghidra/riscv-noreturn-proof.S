	.option	norelax
	.text

	.globl	rea_riscv_window4_caller
	.p2align	1
	.type	rea_riscv_window4_caller, @function
rea_riscv_window4_caller:
.Lwindow4:
	auipc	t1, %pcrel_hi(rea_riscv_stop)
	addi	a1, a1, 1
	addi	a2, a2, 1
	jalr	ra, %pcrel_lo(.Lwindow4)(t1)
	ret
	.size	rea_riscv_window4_caller, .-rea_riscv_window4_caller

	.globl	rea_riscv_window5_caller
	.p2align	1
	.type	rea_riscv_window5_caller, @function
rea_riscv_window5_caller:
.Lwindow5:
	auipc	t1, %pcrel_hi(rea_riscv_stop)
	addi	a1, a1, 1
	addi	a2, a2, 1
	addi	a3, a3, 1
	jalr	ra, %pcrel_lo(.Lwindow5)(t1)
	ret
	.size	rea_riscv_window5_caller, .-rea_riscv_window5_caller

	.globl	rea_riscv_join_caller
	.p2align	1
	.type	rea_riscv_join_caller, @function
rea_riscv_join_caller:
	beqz	a0, .Ljoin_other
.Ljoin:
	auipc	t1, %pcrel_hi(rea_riscv_stop)
	addi	t1, t1, %pcrel_lo(.Ljoin)
.Ljoin_call:
	jalr	ra, 0(t1)
	ret
.Ljoin_other:
	auipc	t1, %pcrel_hi(rea_riscv_stop)
	addi	t1, t1, %pcrel_lo(.Ljoin_other)
	j	.Ljoin_call
	.size	rea_riscv_join_caller, .-rea_riscv_join_caller

	.globl	rea_riscv_reuse_caller
	.p2align	1
	.type	rea_riscv_reuse_caller, @function
rea_riscv_reuse_caller:
.Lreuse:
	auipc	t1, %pcrel_hi(rea_riscv_stop)
	and	t1, t1, t1
	and	t1, t1, t1
	jalr	ra, %pcrel_lo(.Lreuse)(t1)
	ret
	.size	rea_riscv_reuse_caller, .-rea_riscv_reuse_caller
