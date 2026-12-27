import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

class JadxEngineProbe {
    public static void main(String[] args) throws IOException {
        try (InputStream entry = ClassLoader.getSystemResourceAsStream("jadx/api/JadxDecompiler.class")) {
            if (entry == null || !new String(entry.readAllBytes(), StandardCharsets.UTF_8).equals("evidence\n"))
                throw new IOException("Unexpected engine entry");
        }
        if (System.in.read() == -1) throw new IOException("Missing initialization request");
        System.err.println("Read the staged engine and received initialization");
    }
}
