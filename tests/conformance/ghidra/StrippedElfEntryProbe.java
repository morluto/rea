import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Objects;

import ghidra.app.util.bin.ByteArrayProvider;

public final class StrippedElfEntryProbe {
    private static final long ENTRY = 0x401000L;

    public static void main(String[] args) throws Exception {
        ByteBuffer elf = ByteBuffer.allocate(184).order(ByteOrder.LITTLE_ENDIAN);
        elf.put(new byte[]{0x7f, 'E', 'L', 'F', 2, 1, 1});
        elf.putShort(16, (short) 2);
        elf.putShort(18, (short) 62);
        elf.putInt(20, 1);
        elf.putLong(24, ENTRY);
        elf.putLong(32, 64);
        elf.putLong(40, 120);
        elf.putShort(52, (short) 64);
        elf.putShort(54, (short) 56);
        elf.putShort(56, (short) 1);
        elf.putShort(58, (short) 64);
        elf.putShort(60, (short) 1);
        elf.putInt(64, 1);
        check("stripped executable", elf.array(), ENTRY);
        elf.putInt(124, 2);
        check("symbol table", elf.array(), null);
        elf.putInt(124, 11);
        check("dynamic symbol table", elf.array(), null);
        elf.putInt(124, 0);
        elf.putInt(64, 2);
        check("dynamic segment", elf.array(), null);
        elf.putInt(64, 1);
        check("truncated section table", Arrays.copyOf(elf.array(), 183), null);
        elf.putLong(32, 150);
        check("out-of-range program table", elf.array(), null);
    }

    private static void check(String label, byte[] bytes, Long expected) throws Exception {
        try (ByteArrayProvider provider = new ByteArrayProvider(bytes)) {
            Long result = ReaGhidraBridge.strippedElfEntryFromOriginalBytes(provider);
            if (!Objects.equals(expected, result)) {
                throw new AssertionError(label + ": expected " + expected + ", got " + result);
            }
        }
    }
}
