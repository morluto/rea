import ghidra.app.util.headless.HeadlessScript;
import ghidra.program.database.mem.FileBytes;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressIterator;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.lang.Register;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.mem.MemoryBlockSourceInfo;
import java.io.InputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.regex.Pattern;

public final class ReaGhidraPrepareIntelHex extends HeadlessScript {
    private static final int MAX_REGIONS = 1024;
    private static final long ADDRESS_LIMIT = 1L << 32;
    private static final int MAX_PLAN_BYTES = 11 + MAX_REGIONS * 22;
    private static final Pattern DECIMAL = Pattern.compile("[0-9]{1,10}");

    private record Region(long start, long length, long fileOffset) {}
    private record Plan(long reset, List<Region> regions, long packedSize) {}

    @Override
    public void run() throws Exception {
        boolean prepared = false;
        try {
            prepare(getScriptArgs());
            prepared = true;
        } finally {
            if (!prepared) enableHeadlessAnalysis(false);
        }
    }

    private void prepare(String[] args) throws Exception {
        if (args.length != 2) {
            throw new IllegalArgumentException("Intel HEX preparation requires the committed language and an absolute plan path");
        }
        String language = currentProgram.getLanguageID().getIdAsString();
        if (!"Raw Binary".equals(currentProgram.getExecutableFormat()) || !language.equals(args[0]) ||
            !(language.equals("ARM:LE:32:Cortex") || language.equals("ARM:LE:32:v8-m"))) {
            throw new IllegalStateException("Intel HEX preparation requires a BinaryLoader import in the committed ARM M-profile language");
        }
        AddressSpace space = currentProgram.getAddressFactory().getDefaultAddressSpace();
        Register mode = currentProgram.getRegister("TMode");
        if (!"ram".equals(space.getName()) || space.getSize() != 32 || space.getAddressableUnitSize() != 1 || mode == null) {
            throw new IllegalStateException("Intel HEX preparation requires 32-bit byte-addressed default ram with TMode");
        }
        Address zero = space.getAddress(0);
        if (!zero.equals(currentProgram.getImageBase())) {
            throw new IllegalStateException("Intel HEX BinaryLoader import must have image base 0");
        }

        Plan plan = readPlan(Path.of(args[1]));
        Memory memory = currentProgram.getMemory();
        List<FileBytes> files = memory.getAllFileBytes();
        MemoryBlock[] blocks = memory.getBlocks();
        if (files.size() != 1 || blocks.length != 1) {
            throw new IllegalStateException("Intel HEX BinaryLoader import must have one file image and one memory block");
        }
        FileBytes backing = files.get(0);
        MemoryBlock carrier = blocks[0];
        if (backing.getFileOffset() != 0 || backing.getSize() != plan.packedSize() ||
            !mapsFile(carrier, zero, backing, 0, plan.packedSize())) {
            throw new IllegalStateException("Intel HEX BinaryLoader block must map the entire packed file at address and file offset 0");
        }

        monitor.checkCancelled();
        int transaction = currentProgram.startTransaction("Prepare Intel HEX memory map");
        boolean commit = false;
        try {
            memory.removeBlock(carrier, monitor);
            for (Region region : plan.regions()) {
                monitor.checkCancelled();
                Address start = space.getAddress(region.start());
                MemoryBlock block = memory.createInitializedBlock("segment_" + Long.toHexString(region.start()),
                    start, backing, region.fileOffset(), region.length(), false);
                block.setPermissions(true, true, true);
                if (!mapsFile(block, start, backing, region.fileOffset(), region.length()) ||
                    !block.isRead() || !block.isWrite() || !block.isExecute()) {
                    throw new IllegalStateException("Intel HEX region at " + start + " does not match its planned RWX mapping");
                }
            }
            if (!zero.equals(currentProgram.getImageBase())) {
                throw new IllegalStateException("Intel HEX memory map must retain image base 0");
            }
            Address reset = space.getAddress(plan.reset());
            var context = currentProgram.getProgramContext();
            context.setValue(mode, reset, reset, BigInteger.ONE);
            addEntryPoint(reset);
            if (!disassemble(reset) || createFunction(reset, "entry") == null) {
                throw new IllegalStateException("Intel HEX Reset at " + reset + " cannot be decoded as a function");
            }
            AddressIterator entries = currentProgram.getSymbolTable().getExternalEntryPointIterator();
            if (!entries.hasNext() || !reset.equals(entries.next()) || entries.hasNext() ||
                !BigInteger.ONE.equals(context.getValue(mode, reset, false))) {
                throw new IllegalStateException("Intel HEX preparation did not establish a single Thumb Reset entry");
            }
            monitor.checkCancelled();
            currentProgram.getOptions(Program.PROGRAM_INFO).setBoolean("REA Intel HEX prepared", true);
            commit = true;
        } finally {
            currentProgram.endTransaction(transaction, commit);
        }
    }

    private static Plan readPlan(Path path) throws Exception {
        if (!path.isAbsolute() || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException("Intel HEX plan must be an absolute path to a regular file");
        }
        byte[] bytes;
        try (InputStream input = Files.newInputStream(path)) {
            bytes = input.readNBytes(MAX_PLAN_BYTES + 1);
        }
        if (bytes.length > MAX_PLAN_BYTES) {
            throw new IllegalArgumentException("Intel HEX plan exceeds " + MAX_PLAN_BYTES + " bytes");
        }
        String[] lines = new String(bytes, StandardCharsets.UTF_8).split("\n", -1);
        if (lines.length < 3 || lines.length > MAX_REGIONS + 2 || !lines[lines.length - 1].isEmpty()) {
            throw new IllegalArgumentException("Intel HEX plan requires Reset and 1 to 1024 regions, with a final LF");
        }
        long reset = decimal(lines[0], 1);
        if (reset >= ADDRESS_LIMIT || reset % 2 != 0) {
            throw new IllegalArgumentException("Intel HEX Reset must be a 32-bit halfword-aligned code address");
        }

        List<Region> regions = new ArrayList<>(lines.length - 2);
        long packedSize = 0;
        for (int i = 1; i < lines.length - 1; i++) {
            String[] fields = lines[i].split(",", -1);
            int line = i + 1;
            if (fields.length != 2) {
                throw new IllegalArgumentException("Intel HEX plan line " + line + " must specify start,length");
            }
            long start = decimal(fields[0], line);
            long length = decimal(fields[1], line);
            if (length == 0 || start + length > ADDRESS_LIMIT) {
                throw new IllegalArgumentException("Intel HEX plan line " + line + " lies outside the 32-bit byte extent");
            }
            regions.add(new Region(start, length, packedSize));
            packedSize += length;
        }
        regions.sort(Comparator.comparingLong(Region::start));
        long end = 0;
        boolean resetBacked = false;
        for (Region region : regions) {
            if (region.start() < end) {
                throw new IllegalArgumentException("Intel HEX regions overlap at address " + region.start());
            }
            end = region.start() + region.length();
            resetBacked |= region.start() <= reset && reset + 2 <= end;
        }
        if (!resetBacked) {
            throw new IllegalArgumentException("Intel HEX Reset must cover a halfword within a packed region");
        }
        return new Plan(reset, regions, packedSize);
    }

    private static long decimal(String value, int line) {
        if (!DECIMAL.matcher(value).matches()) {
            throw new IllegalArgumentException("Intel HEX plan line " + line + " requires ASCII decimal fields");
        }
        return Long.parseLong(value);
    }

    private static boolean mapsFile(MemoryBlock block, Address start, FileBytes backing, long offset, long length) {
        if (!block.getStart().equals(start) || block.isOverlay() || !block.isInitialized() || block.getSize() != length) {
            return false;
        }
        List<MemoryBlockSourceInfo> sources = block.getSourceInfos();
        if (sources.size() != 1) return false;
        MemoryBlockSourceInfo source = sources.get(0);
        return start.equals(source.getMinAddress()) && source.getFileBytesOffset() == offset &&
            source.getLength() == length && source.getFileBytes().map(backing::equals).orElse(false);
    }
}
