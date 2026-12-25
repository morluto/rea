import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressOutOfBoundsException;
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
import java.util.function.BiConsumer;

final class ReaGhidraDelphiStrings {
    static final String ANSI_LAYOUT = "delphi_ansi_literal";
    static final String UNICODE_LAYOUT = "delphi_unicode_literal";
    private static final String DEFAULT_ANSI_CHARSET = "windows-1252";
    private static final byte[] BORLAND_STUB =
        "This program must be run under Win".getBytes(StandardCharsets.US_ASCII);
    private static final String RESOURCE_SECTION = ".rsrc";
    private static final int STUB_SEARCH_BYTES = 512;
    private static final int LITERAL_REFERENCE_COUNT = -1;
    private static final int WORD_BYTES = 4;
    private static final int PREFIX_BYTES = 8;
    private static final int SCAN_BYTES = 1 << 20;
    private static final int TYPED_PREFIX_BYTES = 12;
    private static final int UTF16_CODE_PAGE = 1200;
    private static final int UTF8_CODE_PAGE = 65001;

    record Literal(
        Address address,
        String value,
        String layout,
        String encoding,
        boolean encodingInferred,
        int byteLength
    ) {}

    private record Encoding(String name, Charset charset, boolean inferred) {}

    private final TreeMap<Address, Literal> literals = new TreeMap<>();

    static ReaGhidraDelphiStrings read(Program program, TaskMonitor monitor) throws CancelledException {
        ReaGhidraDelphiStrings result = new ReaGhidraDelphiStrings();
        if (program.getLanguage().isBigEndian() || !isBorland(program)) return result;
        String ansiCharset = ansiCharset(program);
        Map<Integer, Literal> unreferenced = new HashMap<>();
        for (MemoryBlock block : loadedBlocks(program)) {
            scan(program, block, 0, monitor, (address, value) -> {
                if (value != LITERAL_REFERENCE_COUNT) return;
                Literal literal = literalAt(program, block, address, ansiCharset);
                if (literal == null) return;
                if (hasDataReference(program, literal.address())) result.add(literal);
                else unreferenced.put((int) literal.address().getOffset(), literal);
            });
        }
        if (unreferenced.isEmpty()) return result;
        for (MemoryBlock block : loadedBlocks(program)) {
            for (int phase = 0; phase < WORD_BYTES; phase++) {
                scan(program, block, phase, monitor, (address, value) -> {
                    Literal literal = unreferenced.get(value);
                    if (literal != null) result.add(literal);
                });
            }
        }
        return result;
    }

    private void add(Literal literal) {
        literals.put(literal.address(), literal);
    }

    private static List<MemoryBlock> loadedBlocks(Program program) {
        return Arrays.stream(program.getMemory().getBlocks())
            .filter(block -> block.isInitialized() && block.isLoaded() && !block.isOverlay())
            .filter(block -> !block.getName().equals(RESOURCE_SECTION))
            .toList();
    }

    private static void scan(
        Program program,
        MemoryBlock block,
        int phase,
        TaskMonitor monitor,
        BiConsumer<Address, Integer> visit
    ) throws CancelledException {
        long skip = Math.floorMod(phase - block.getStart().getOffset(), (long) WORD_BYTES);
        byte[] bytes = new byte[SCAN_BYTES];
        for (long offset = skip; offset + WORD_BYTES <= block.getSize(); offset += SCAN_BYTES) {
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
            while (words.remaining() >= WORD_BYTES) {
                int position = words.position();
                visit.accept(start.add(position), words.getInt());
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

    private static String ansiCharset(Program program) {
        MemoryBlock resources = program.getMemory().getBlock(RESOURCE_SECTION);
        if (resources == null || !resources.isInitialized()) return DEFAULT_ANSI_CHARSET;
        byte[] key = "Translation\0".getBytes(StandardCharsets.UTF_16LE);
        Address found = program.getMemory().findBytes(
            resources.getStart(), resources.getEnd(), key, null, true, TaskMonitor.DUMMY);
        if (found == null) return DEFAULT_ANSI_CHARSET;
        long value = found.subtract(resources.getStart()) + key.length;
        value += Math.floorMod(-value, (long) WORD_BYTES);
        try {
            int codePage = Short.toUnsignedInt(
                program.getMemory().getShort(resources.getStart().add(value + 2)));
            String charset = charsetName(codePage);
            return charset == null ? DEFAULT_ANSI_CHARSET : charset;
        }
        catch (MemoryAccessException | AddressOutOfBoundsException exception) {
            return DEFAULT_ANSI_CHARSET;
        }
    }

    private static String charsetName(int codePage) {
        String name = codePage == UTF8_CODE_PAGE ? "UTF-8" : "windows-" + codePage;
        return Charset.isSupported(name) ? name : null;
    }

    private static Literal literalAt(
        Program program,
        MemoryBlock block,
        Address prefix,
        String ansiCharset
    ) {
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
            byte[] bytes = new byte[Math.toIntExact(byteLength)];
            if (memory.getBytes(address, bytes) != bytes.length) return null;
            Encoding encoding = unicode
                ? new Encoding("UTF-16LE", StandardCharsets.UTF_16LE, false)
                : ansiEncoding(bytes, elementSize == 1 ? charsetName(codePage) : null, ansiCharset);
            return new Literal(
                address,
                new String(bytes, encoding.charset()),
                unicode ? UNICODE_LAYOUT : ANSI_LAYOUT,
                encoding.name(),
                encoding.inferred(),
                bytes.length
            );
        }
        catch (MemoryAccessException exception) {
            return null;
        }
    }

    private static boolean hasDataReference(Program program, Address address) {
        for (Reference reference : program.getReferenceManager().getReferencesTo(address)) {
            if (!reference.getReferenceType().isFlow()) return true;
        }
        return false;
    }

    private static Encoding ansiEncoding(byte[] bytes, String declared, String programCharset) {
        boolean ascii = true;
        for (byte value : bytes) ascii &= value >= 0;
        if (ascii) return new Encoding("US-ASCII", StandardCharsets.US_ASCII, false);
        String name = declared == null ? programCharset : declared;
        return new Encoding(name, Charset.forName(name), declared == null);
    }
}
