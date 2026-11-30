/* Linux x86-64 PIE used by the real Kuna structure verifier. */
.text
.globl _start, rea_structure, rea_target, rea_tail
.type _start,@function
_start:
  call rea_structure
  mov $60,%eax
  xor %edi,%edi
  syscall
.size _start,.-_start
.type rea_structure,@function
rea_structure:
  lea rea_cell(%rip),%rax
  mov rea_cell(%rip),%edi
  test %edi,%edi
  je .Lcall
  mov %edi,rea_cell(%rip)
.Lcall:
  call rea_target
  jmp rea_tail
.size rea_structure,.-rea_structure
.type rea_target,@function
rea_target:
  ret
.size rea_target,.-rea_target
.type rea_tail,@function
rea_tail:
  ret
.size rea_tail,.-rea_tail
.data
.globl rea_cell,rea_pointer_slot
.type rea_cell,@object
.size rea_cell,4
rea_cell:
  .long 1
.section .data.rel.ro,"aw",@progbits
.type rea_pointer_slot,@object
.size rea_pointer_slot,8
rea_pointer_slot:
  .quad rea_target
