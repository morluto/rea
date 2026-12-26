import ghidra.app.util.headless.HeadlessScript;
import ghidra.program.database.mem.FileBytes;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.mem.MemoryBlockSourceInfo;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

public final class ReaGhidraPrepareEspApp extends HeadlessScript {
    private static final int MAX_SEGMENTS = 16;
    private static final int MAX_PLAN_BYTES = 11 + MAX_SEGMENTS * 37;
    private static final long ADDRESS_LIMIT = 1L << 32;
    private static final Pattern DECIMAL = Pattern.compile("[0-9]{1,10}");

    private record Segment(long start, long length, long dumpOffset, boolean writable) {}
    private record Plan(long entry, List<Segment> segments) {}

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
        if (args.length != 3) {
            throw new IllegalArgumentException("ESP app preparation requires the committed language, compiler, and private plan path");
        }
        if (!"Raw Binary".equals(currentProgram.getExecutableFormat()) ||
            !args[0].equals(currentProgram.getLanguageID().getIdAsString()) ||
            !args[1].equals(currentProgram.getCompilerSpec().getCompilerSpecID().getIdAsString())) {
            throw new IllegalStateException("ESP app preparation requires a BinaryLoader import with the committed RV32 language and compiler");
        }
        AddressSpace space = currentProgram.getAddressFactory().getDefaultAddressSpace();
        Address zero = space.getAddress(0);
        if (!"ram".equals(space.getName()) || space.getSize() != 32 || space.getAddressableUnitSize() != 1 ||
            !zero.equals(currentProgram.getImageBase())) {
            throw new IllegalStateException("ESP app preparation requires 32-bit byte-addressed ram with image base 0");
        }

        Memory memory = currentProgram.getMemory();
        List<FileBytes> files = memory.getAllFileBytes();
        MemoryBlock carrier = memory.getBlock(zero);
        if (files.size() != 1 || carrier == null) {
            throw new IllegalStateException("ESP app preparation requires one original dump backed at address zero");
        }
        FileBytes backing = files.get(0);
        for (MemoryBlock block : memory.getBlocks()) {
            if (block.equals(carrier)) continue;
            if (space.equals(block.getStart().getAddressSpace()) || block.isInitialized() ||
                block.isOverlay() || block.isExecute() ||
                block.getSourceInfos().stream().anyMatch(info -> info.getFileBytes().isPresent())) {
                throw new IllegalStateException("Unexpected block beside the ESP dump at " + block.getStart() +
                    " in " + block.getStart().getAddressSpace().getName() +
                    ", initialized=" + block.isInitialized() + ", executable=" + block.isExecute());
            }
        }
        List<MemoryBlockSourceInfo> sources = carrier.getSourceInfos();
        if (backing.getFileOffset() != 0 || !zero.equals(carrier.getStart()) || carrier.isOverlay() ||
            !carrier.isInitialized() || carrier.getSize() != backing.getSize() || sources.size() != 1) {
            throw new IllegalStateException("ESP app preparation requires the whole original dump at address and file offset 0");
        }
        MemoryBlockSourceInfo source = sources.get(0);
        if (!zero.equals(source.getMinAddress()) || source.getFileBytesOffset() != 0 ||
            source.getLength() != backing.getSize() || !source.getFileBytes().map(backing::equals).orElse(false)) {
            throw new IllegalStateException("ESP app BinaryLoader block lacks exact original dump backing");
        }
        Plan plan = readPlan(Path.of(args[2]), backing.getSize());

        monitor.checkCancelled();
        int transaction = currentProgram.startTransaction("Prepare ESP app memory map");
        boolean commit = false;
        try {
            memory.removeBlock(carrier, monitor);
            for (Segment segment : plan.segments()) {
                monitor.checkCancelled();
                MemoryBlock block = memory.createInitializedBlock("segment_" + Long.toHexString(segment.start()),
                    space.getAddress(segment.start()), backing, segment.dumpOffset(), segment.length(), false);
                block.setPermissions(true, segment.writable(), true);
            }
            addEntryPoint(space.getAddress(plan.entry()));
            monitor.checkCancelled();
            currentProgram.getOptions(Program.PROGRAM_INFO).setBoolean("REA raw binary prepared", true);
            commit = true;
        } finally {
            currentProgram.endTransaction(transaction, commit);
        }
    }

    private static Plan readPlan(Path path, long dumpSize) throws Exception {
        if (!path.isAbsolute() || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException("ESP app plan must be an absolute path to a regular file");
        }
        byte[] bytes;
        try (InputStream input = Files.newInputStream(path)) {
            bytes = input.readNBytes(MAX_PLAN_BYTES + 1);
        }
        if (bytes.length > MAX_PLAN_BYTES) {
            throw new IllegalArgumentException("ESP app plan exceeds " + MAX_PLAN_BYTES + " bytes");
        }
        String[] lines = new String(bytes, StandardCharsets.UTF_8).split("\n", -1);
        if (lines.length < 3 || lines.length > MAX_SEGMENTS + 2 || !lines[lines.length - 1].isEmpty()) {
            throw new IllegalArgumentException("ESP app plan requires an entry and 1 to 16 segments, with a final LF");
        }
        long entry = decimal(lines[0], 1);
        if (entry >= ADDRESS_LIMIT || entry % 2 != 0) {
            throw new IllegalArgumentException("ESP app entry must be a 32-bit halfword-aligned address");
        }
        List<Segment> segments = new ArrayList<>(lines.length - 2);
        boolean entryBacked = false;
        for (int i = 1; i < lines.length - 1; i++) {
            int line = i + 1;
            String[] fields = lines[i].split(",", -1);
            if (fields.length != 4 || !(fields[3].equals("rx") || fields[3].equals("rwx"))) {
                throw new IllegalArgumentException("ESP app plan line " + line + " must specify start,length,dump offset,permissions (rx or rwx)");
            }
            long start = decimal(fields[0], line);
            long length = decimal(fields[1], line);
            long dumpOffset = decimal(fields[2], line);
            if (length == 0 || start + length > ADDRESS_LIMIT || dumpOffset + length > dumpSize) {
                throw new IllegalArgumentException("ESP app plan line " + line + " exceeds the load address space or dump extent");
            }
            segments.add(new Segment(start, length, dumpOffset, fields[3].equals("rwx")));
            entryBacked |= start <= entry && entry + 2 <= start + length;
        }
        if (!entryBacked) {
            throw new IllegalArgumentException("ESP app entry lacks a file-backed segment");
        }
        return new Plan(entry, segments);
    }

    private static long decimal(String value, int line) {
        if (!DECIMAL.matcher(value).matches()) {
            throw new IllegalArgumentException("ESP app plan line " + line + " requires ASCII decimal fields");
        }
        return Long.parseLong(value);
    }
}
