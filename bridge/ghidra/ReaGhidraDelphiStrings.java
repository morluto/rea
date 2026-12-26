import ghidra.app.util.bin.format.pe.ResourceDataDirectory;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryAccessException;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.Reference;
import ghidra.util.exception.CancelledException;
import ghidra.util.task.TaskMonitor;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

final class ReaGhidraDelphiStrings {
    static final String ANSI_LAYOUT = "delphi_ansi_literal";
    static final String UNICODE_LAYOUT = "delphi_unicode_literal";
    private static final String DEFAULT_ANSI_CHARSET = "windows-1252";
    private static final byte[] BORLAND_STUB =
        "This program must be run under Win".getBytes(StandardCharsets.US_ASCII);
    private static final String RESOURCE_SECTION = ".rsrc";
    private static final int STUB_SEARCH_BYTES = 512;
    private static final long LITERAL_REFERENCE_COUNT = 0xffffffffL;
    private static final int WORD_BYTES = 4;
    private static final int PREFIX_BYTES = 8;
    private static final int SCAN_BYTES = 1 << 20;
    private static final int TYPED_PREFIX_BYTES = 12;
    private static final int NO_CODE_PAGE = 0;
    private static final int FIRST_WINDOWS_CODE_PAGE = 874;
    private static final int UTF16_CODE_PAGE = 1200;
    private static final int RAW_CODE_PAGE = 0xffff;

    record Literal(
        Address address,
        String value,
        String layout,
        String encoding,
        boolean encodingInferred,
        int byteLength
    ) {}

    private record Encoding(String name, Charset charset, boolean inferred) {}

    private record Candidate(Address prefix, Address address, int byteLength, boolean unicode, int codePage) {
        Address terminator() {
            return address.add(byteLength);
        }
    }

    private interface WordVisitor {
        void accept(Address address, long value);
    }

    private final TreeMap<Address, Literal> literals = new TreeMap<>();

    static ReaGhidraDelphiStrings read(Program program, TaskMonitor monitor) throws CancelledException {
        ReaGhidraDelphiStrings result = new ReaGhidraDelphiStrings();
        if (program.getLanguage().isBigEndian() || !isBorland(program)) return result;
        List<MemoryBlock> blocks = loadedBlocks(program);
        TreeMap<Address, Candidate> used = new TreeMap<>();
        Map<Long, Candidate> unreferenced = new HashMap<>();
        for (MemoryBlock block : blocks) {
            scan(block, WORD_BYTES, 0, monitor, (address, value) -> {
                if (value != LITERAL_REFERENCE_COUNT) return;
                Candidate candidate = candidateAt(program, block, address);
                if (candidate == null) return;
                if (hasDataReference(program, candidate.address())) used.put(candidate.address(), candidate);
                else unreferenced.put(candidate.address().getOffset(), candidate);
            });
        }
        int pointerBytes = program.getDefaultPointerSize() == Long.BYTES ? Long.BYTES : WORD_BYTES;
        for (MemoryBlock block : blocks) {
            for (int phase = 0; phase < pointerBytes && !unreferenced.isEmpty(); phase++) {
                scan(block, pointerBytes, phase, monitor, (address, value) -> {
                    Candidate candidate = unreferenced.get(value);
                    if (candidate != null) used.put(candidate.address(), candidate);
                });
            }
        }
        result.decode(program, used, monitor);
        return result;
    }

    private void decode(Program program, TreeMap<Address, Candidate> used, TaskMonitor monitor)
        throws CancelledException {
        String programCharset = programCharset(program);
        Address following = null;
        for (Candidate candidate : used.descendingMap().values()) {
            monitor.checkCancelled();
            boolean overlaps = following != null && candidate.address().hasSameAddressSpace(following) &&
                candidate.terminator().compareTo(following) >= 0;
            if (overlaps) continue;
            Literal literal = literal(program, candidate, programCharset);
            if (literal == null) continue;
            literals.put(literal.address(), literal);
            following = candidate.prefix();
        }
    }

    private static List<MemoryBlock> loadedBlocks(Program program) {
        return Arrays.stream(program.getMemory().getBlocks())
            .filter(block -> block.isInitialized() && block.isLoaded() && !block.isOverlay())
            .filter(block -> !block.getName().equals(RESOURCE_SECTION))
            .toList();
    }

    private static void scan(
        MemoryBlock block,
        int width,
        int phase,
        TaskMonitor monitor,
        WordVisitor visit
    ) throws CancelledException {
        long skip = Math.floorMod(phase - block.getStart().getOffset(), (long) width);
        byte[] bytes = new byte[SCAN_BYTES];
        for (long offset = skip; offset + width <= block.getSize(); offset += SCAN_BYTES) {
            monitor.checkCancelled();
            Address start = block.getStart().add(offset);
            int read;
            try {
                read = block.getBytes(start, bytes, 0, (int) Math.min(SCAN_BYTES, block.getSize() - offset));
            }
            catch (MemoryAccessException exception) {
                return;
            }
            ByteBuffer words = ByteBuffer.wrap(bytes, 0, read).order(ByteOrder.LITTLE_ENDIAN);
            while (words.remaining() >= width) {
                int position = words.position();
                long value = width == Long.BYTES ? words.getLong() : Integer.toUnsignedLong(words.getInt());
                visit.accept(start.add(position), value);
            }
        }
    }

    Collection<Literal> all() {
        return literals.values();
    }

    Literal containing(Address address) {
        Map.Entry<Address, Literal> entry = literals.floorEntry(address);
        if (entry == null || !entry.getKey().hasSameAddressSpace(address)) return null;
        return address.subtract(entry.getKey()) < entry.getValue().byteLength() ? entry.getValue() : null;
    }

    private static boolean isBorland(Program program) {
        String compiler = program.getCompiler();
        return program.getCompilerSpec().getCompilerSpecID().getIdAsString().startsWith("borland") ||
            compiler != null && compiler.toLowerCase(Locale.ROOT).startsWith("borland") ||
            hasBorlandStub(program);
    }

    private static boolean hasBorlandStub(Program program) {
        Address start = program.getImageBase();
        MemoryBlock block = program.getMemory().getBlock(start);
        if (block == null || !block.isInitialized()) return false;
        Address end = start.add(Math.min(STUB_SEARCH_BYTES, block.getEnd().subtract(start) + 1) - 1);
        return program.getMemory().findBytes(start, end, BORLAND_STUB, null, true, TaskMonitor.DUMMY) != null;
    }

    private static String programCharset(Program program) {
        String translation = program.getOptions(Program.PROGRAM_INFO)
            .getString(ResourceDataDirectory.getPeResourceProperty("Translation"), null);
        if (translation == null) return DEFAULT_ANSI_CHARSET;
        try {
            int codePage = Integer.parseUnsignedInt(translation, 16) >>> 16;
            String charset = codePage == UTF16_CODE_PAGE ? null : charsetName(codePage);
            return charset == null ? DEFAULT_ANSI_CHARSET : charset;
        }
        catch (NumberFormatException exception) {
            return DEFAULT_ANSI_CHARSET;
        }
    }

    private static String charsetName(int codePage) {
        String name = switch (codePage) {
            case 20127 -> "US-ASCII";
            case 20866 -> "KOI8-R";
            case 21866 -> "KOI8-U";
            case 20932, 51932 -> "EUC-JP";
            case 51949 -> "EUC-KR";
            case 54936 -> "GB18030";
            case 65001 -> "UTF-8";
            default -> {
                if (codePage > 28590 && codePage < 28606) yield "ISO-8859-" + (codePage - 28590);
                String oem = "cp" + codePage;
                yield codePage < FIRST_WINDOWS_CODE_PAGE && Charset.isSupported(oem)
                    ? Charset.forName(oem).name()
                    : "windows-" + codePage;
            }
        };
        return Charset.isSupported(name) ? name : null;
    }

    private static Candidate candidateAt(Program program, MemoryBlock block, Address prefix) {
        if (block.getEnd().subtract(prefix) < PREFIX_BYTES) return null;
        Memory memory = program.getMemory();
        try {
            int length = memory.getInt(prefix.add(WORD_BYTES));
            if (length < 1) return null;
            Address address = prefix.add(PREFIX_BYTES);
            boolean typed = address.subtract(block.getStart()) >= TYPED_PREFIX_BYTES;
            int elementSize = typed ? Short.toUnsignedInt(memory.getShort(address.subtract(10))) : 0;
            int codePage = typed ? Short.toUnsignedInt(memory.getShort(address.subtract(TYPED_PREFIX_BYTES))) : 0;
            boolean unicode = elementSize == 2 && codePage == UTF16_CODE_PAGE;
            int terminatorBytes = unicode ? 2 : 1;
            long byteLength = (long) length * terminatorBytes;
            if (byteLength + terminatorBytes > block.getEnd().subtract(address) + 1) return null;
            for (int index = 0; index < terminatorBytes; index++) {
                if (memory.getByte(address.add(byteLength + index)) != 0) return null;
            }
            boolean declared = elementSize == 1 && codePage != RAW_CODE_PAGE;
            return new Candidate(prefix, address, Math.toIntExact(byteLength), unicode, declared ? codePage : NO_CODE_PAGE);
        }
        catch (MemoryAccessException exception) {
            return null;
        }
    }

    private static Literal literal(Program program, Candidate candidate, String programCharset) {
        byte[] bytes = new byte[candidate.byteLength()];
        try {
            if (program.getMemory().getBytes(candidate.address(), bytes) != bytes.length) return null;
        }
        catch (MemoryAccessException exception) {
            return null;
        }
        Encoding encoding = candidate.unicode()
            ? new Encoding("UTF-16LE", StandardCharsets.UTF_16LE, false)
            : ansiEncoding(bytes, candidate.codePage(), programCharset);
        return new Literal(
            candidate.address(),
            new String(bytes, encoding.charset()),
            candidate.unicode() ? UNICODE_LAYOUT : ANSI_LAYOUT,
            encoding.name(),
            encoding.inferred(),
            bytes.length
        );
    }

    private static boolean hasDataReference(Program program, Address address) {
        for (Reference reference : program.getReferenceManager().getReferencesTo(address)) {
            if (!reference.getReferenceType().isFlow()) return true;
        }
        return false;
    }

    private static Encoding ansiEncoding(byte[] bytes, int codePage, String programCharset) {
        boolean ascii = true;
        for (byte value : bytes) ascii &= value >= 0;
        if (ascii) return new Encoding("US-ASCII", StandardCharsets.US_ASCII, false);
        if (codePage == NO_CODE_PAGE)
            return new Encoding(programCharset, Charset.forName(programCharset), true);
        String declared = charsetName(codePage);
        return declared == null
            ? new Encoding("code page " + codePage, StandardCharsets.US_ASCII, false)
            : new Encoding(declared, Charset.forName(declared), false);
    }
}
