ENTRY(rea_entry)
PHDRS
{
  dram PT_LOAD;
  iram PT_LOAD;
  irom PT_LOAD;
}
SECTIONS
{
  .data 0x3FFE8000 : { *(.flash.appdesc) *(.flash.rodata) *(.dram0.data) *(.data .data.* .sdata .sdata.*) *(.rodata .rodata.* .srodata .srodata.*) } :dram
  .text 0x40100000 : { *(.iram0.text) *(.text .text.*) } :iram
  .irom0.text 0x40201010 : { *(.flash.text) } :irom
  /DISCARD/ : { *(.comment) *(.note.*) }
}
