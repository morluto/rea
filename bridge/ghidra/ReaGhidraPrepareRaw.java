import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.lang.Register;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.mem.MemoryBlockSourceInfo;
import java.math.BigInteger;
import java.util.TreeSet;

public final class ReaGhidraPrepareRaw extends GhidraScript {
    private static final String SH_PROLOGUE_POINTERS = "sh-prologue-pointers-v1";

    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 5) {
            throw new IllegalArgumentException(
                "Raw binary preparation requires the committed language, load base, entry, entry context and code-pointer seeding"
            );
        }
        String expectedLanguage = arguments[0];
        String baseHex = arguments[1];
        String entryHex = arguments[2];
        String entryContext = arguments[3];
        String codePointerSeeding = arguments[4];
        if (!codePointerSeeding.equals("none") && !codePointerSeeding.equals(SH_PROLOGUE_POINTERS)) {
            throw new IllegalArgumentException("Raw binary code-pointer seeding must be none or " + SH_PROLOGUE_POINTERS);
        }
        if (!currentProgram.getLanguageID().getIdAsString().equals(expectedLanguage) ||
            !currentProgram.getExecutableFormat().equals("Raw Binary")) {
            throw new IllegalArgumentException(
                "Raw binary preparation requires the committed language and BinaryLoader import"
            );
        }
        Address base = currentProgram.getAddressFactory().getDefaultAddressSpace().getAddress(baseHex);
        Address entry = currentProgram.getAddressFactory().getDefaultAddressSpace().getAddress(entryHex);
        MemoryBlock block = base == null ? null : currentProgram.getMemory().getBlock(base);
        boolean fileStart = false;
        if (block != null) {
            for (MemoryBlockSourceInfo source : block.getSourceInfos()) {
                if (source.getFileBytes().isPresent() && source.getFileBytesOffset() == 0 &&
                    base.equals(source.getMinAddress())) {
                    fileStart = true;
                    break;
                }
            }
        }
        if (!fileStart) {
            throw new IllegalArgumentException(
                "Raw binary import must map file offset 0 at the committed load base"
            );
        }
        if (entry == null || !block.contains(entry)) {
            throw new IllegalArgumentException("Raw binary entry must lie inside the source-backed load block");
        }
        if (!entryContext.equals("language-default")) {
            String[] assignment = entryContext.split("=", 2);
            if (assignment.length != 2 || !assignment[1].startsWith("0x")) {
                throw new IllegalArgumentException("Raw binary entry context must be language-default or REGISTER=0xVALUE");
            }
            Register register = currentProgram.getRegister(assignment[0]);
            BigInteger expected = new BigInteger(assignment[1].substring(2), 16);
            if (register == null ||
                !expected.equals(currentProgram.getProgramContext().getValue(register, entry, false))) {
                throw new IllegalStateException("Raw binary entry context " + entryContext + " is not in effect at the entry");
            }
        }
        addEntryPoint(entry);
        if (!disassemble(entry) || createFunction(entry, "entry") == null) {
            throw new IllegalStateException("Raw binary entry cannot be decoded as a function");
        }
        if (codePointerSeeding.equals(SH_PROLOGUE_POINTERS)) {
            seedSuperHPointerTargets();
        }
        currentProgram.getOptions(Program.PROGRAM_INFO).setBoolean("REA raw binary prepared", true);
    }

    private void seedSuperHPointerTargets() throws Exception {
        Memory memory = currentProgram.getMemory();
        TreeSet<Long> targets = new TreeSet<>();
        for (MemoryBlock block : memory.getBlocks()) {
            if (!block.isInitialized()) {
                continue;
            }
            Address start = block.getStart();
            long end = block.getEnd().getOffset();
            for (long at = (start.getOffset() + 3L) & ~3L; at + 3L <= end; at += 4L) {
                long value = memory.getInt(start.getNewAddress(at)) & 0xFFFFFFFFL;
                if ((value & 1L) != 0L || value < 0x100L) {
                    continue;
                }
                Address target = start.getNewAddress(value);
                MemoryBlock targetBlock = memory.getBlock(target);
                if (targetBlock == null || !targetBlock.isInitialized() ||
                    !memory.contains(target.add(1L))) {
                    continue;
                }
                int word = memory.getShort(target) & 0xFFFF;
                if (word == 0x4F22 || (word & 0xFF0F) == 0x2F06) {
                    targets.add(value);
                }
            }
        }
        int seeded = 0;
        Address base = currentProgram.getAddressFactory().getDefaultAddressSpace().getAddress(0L);
        for (long value : targets) {
            Address target = base.getNewAddress(value);
            if (getFunctionContaining(target) != null || !disassemble(target)) {
                continue;
            }
            if (createFunction(target, null) != null) {
                seeded++;
            }
        }
        println("REA SuperH code-pointer seeding: candidates=" + targets.size() + " seeded=" + seeded);
    }
}
