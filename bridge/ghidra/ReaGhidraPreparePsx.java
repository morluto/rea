import java.math.BigInteger;
import ghidra.app.script.GhidraScript;
import ghidra.program.database.mem.FileBytes;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.MemoryBlock;

public final class ReaGhidraPreparePsx extends GhidraScript {
    @Override
    public void run() throws Exception {
        String[] args = getScriptArgs();
        if (args.length != 9 || !currentProgram.getLanguageID().getIdAsString().equals("MIPS:LE:32:default") ||
                !currentProgram.getCompilerSpec().getCompilerSpecID().getIdAsString().equals("default") ||
                !currentProgram.getExecutableFormat().equals("Raw Binary")) {
            throw new IllegalArgumentException("PS-X EXE requires its committed loader and language");
        }
        long expectedFileSize = Long.parseLong(args[0]);
        long textOffset = Long.parseLong(args[1]);
        Address base = toAddr(Long.parseLong(args[2]));
        long textSize = Long.parseLong(args[3]);
        Address entry = toAddr(Long.parseLong(args[4]));
        BigInteger gp = new BigInteger(args[5]);
        BigInteger stack = args[6].equals("unset") ? null : new BigInteger(args[6]);
        Address bssStart = toAddr(Long.parseLong(args[7]));
        long bssSize = Long.parseLong(args[8]);

        var originals = currentProgram.getMemory().getAllFileBytes();
        if (originals.size() != 1) {
            throw new IllegalArgumentException("Expected one original PS-X file");
        }
        FileBytes file = originals.get(0);
        MemoryBlock[] imported = currentProgram.getMemory().getBlocks();
        if (file.getSize() != expectedFileSize || textOffset < 0 || textSize <= 0 ||
                textOffset > expectedFileSize - textSize || imported.length != 1 ||
                !imported[0].isInitialized() || imported[0].getStart().getOffset() != 0 ||
                imported[0].getSize() != expectedFileSize) {
            throw new IllegalArgumentException("Expected an unchanged complete BinaryLoader import");
        }
        currentProgram.getMemory().removeBlock(imported[0], monitor);
        currentProgram.setImageBase(base, true);
        MemoryBlock text = currentProgram.getMemory().createInitializedBlock(
            "psx_payload", base, file, textOffset, textSize, false);
        text.setRead(true);
        text.setWrite(true);
        text.setExecute(true);
        if (bssSize != 0) {
            MemoryBlock bss = currentProgram.getMemory().createUninitializedBlock(
                "psx_bss", bssStart, bssSize, false);
            bss.setRead(true);
            bss.setWrite(true);
            bss.setExecute(false);
        }
        if (stack != null) {
            var frame = currentProgram.getRegister("fp");
            if (frame == null) frame = currentProgram.getRegister("s8");
            if (frame == null) throw new IllegalStateException("MIPS frame-pointer register is unavailable");
            currentProgram.getProgramContext().setValue(currentProgram.getRegister("sp"), entry, entry, stack);
            currentProgram.getProgramContext().setValue(frame, entry, entry, stack);
        }
        currentProgram.getProgramContext().setValue(currentProgram.getRegister("gp"), entry, entry, gp);
        addEntryPoint(entry);
        disassemble(entry);
        if (getInstructionAt(entry) == null)
            throw new IllegalStateException("PS-X entry cannot be decoded at " + entry);
        if (getFunctionAt(entry) == null && createFunction(entry, "entry") == null)
            throw new IllegalStateException("PS-X entry function cannot be created at " + entry);
        currentProgram.getOptions(Program.PROGRAM_INFO).setBoolean("REA PS-X EXE prepared", true);
    }
}
