import java.nio.file.Files;
import java.nio.file.Path;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import javax.tools.ToolProvider;

public class ArchiveFixture {
    private static final String ENTRY = "example/Version.class";
    private static final String COMPANION = "example/Companion.class";

    public static void main(String[] args) throws Exception {
        Path root = Files.createDirectory(Path.of(args[0]));
        Path source = Files.writeString(root.resolve("Version.java"),
            "package example; public final class Version { public int value() { return 42; } }"
            + " final class Companion {}");
        Path library = root.resolve("library.jar");
        Path inactive = root.resolve("inactive.jar");
        Manifest manifest = new Manifest();
        manifest.getMainAttributes().putValue("Manifest-Version", "1.0");
        manifest.getMainAttributes().putValue("Multi-Release", "true");
        Manifest disabled = new Manifest(manifest);
        disabled.getMainAttributes().putValue("Multi-Release", "false");
        try (var jar = new JarOutputStream(Files.newOutputStream(library), manifest);
             var plain = new JarOutputStream(Files.newOutputStream(inactive), disabled)) {
            var outputs = java.util.List.of(jar, plain);
            for (int release : new int[]{8, 11, 21}) {
                String version = Integer.toString(release);
                Path classes = Files.createDirectory(root.resolve(version));
                int status = ToolProvider.getSystemJavaCompiler().run(null, null, null,
                    "-proc:none", "--release", version, "-d", classes.toString(), source.toString());
                if (status != 0) throw new IllegalStateException("javac failed for " + release);
                String prefix = release == 8 ? "" : "META-INF/versions/" + release + "/";
                for (var output : outputs) {
                    add(output, prefix + ENTRY, classes.resolve(ENTRY));
                    if (release == 8) add(output, COMPANION, classes.resolve(COMPANION));
                }
            }
            for (var output : outputs) {
                output.putNextEntry(new JarEntry("META-INF/versions/17/" + ENTRY + "/"));
                output.closeEntry();
            }
        }

        for (String release : new String[]{"8", "11", "17", "21"}) {
            try (var jar = new JarFile(library.toFile(), false, JarFile.OPEN_READ, Runtime.Version.parse(release))) {
                record(root, jar, release, ENTRY);
                if (release.equals("17")) record(root, jar, "companion", COMPANION);
            }
        }
        try (var jar = new JarFile(inactive.toFile(), false, JarFile.OPEN_READ, Runtime.Version.parse("17"))) {
            if (jar.isMultiRelease()) throw new IllegalStateException("unexpected multi-release lookup");
            record(root, jar, "inactive", ENTRY);
        }
        pack(root.resolve("desktop.jar"), "lib/library.jar", library);
        Path war = root.resolve("app.war");
        try (var jar = new JarOutputStream(Files.newOutputStream(war))) {
            add(jar, "WEB-INF/classes/" + ENTRY, root.resolve("8.class"));
            add(jar, "WEB-INF/lib/library.jar", library);
        }
        pack(root.resolve("server.ear"), "app.war", war);
        buildDebugClasses(Files.createDirectory(root.resolve("debug")));
    }

    private static void buildDebugClasses(Path root) throws Exception {
        Path source = Files.writeString(root.resolve("DebugOracle.java"), """
            import java.util.List;

            final class DebugOracle {
                static int compute(int value) {
                    int result;
                    if (value > 0) {
                        int plus = value + 1;
                        result = plus + 5;
                    } else {
                        int minus = value - 1;
                        result = minus * 5;
                    }
                    return result;
                }

                static double compute(int factor, long base) {
                    double scale = 3.5;
                    List<String> words = List.of("fixture");
                    return scale * (base + factor + words.size());
                }
            }
            """);
        var javap = java.util.spi.ToolProvider.findFirst("javap").orElseThrow();
        for (String kind : new String[]{"full", "stripped"}) {
            Path classes = Files.createDirectory(root.resolve(kind));
            int status = ToolProvider.getSystemJavaCompiler().run(
                null, null, null, "-proc:none",
                kind.equals("full") ? "-g" : "-g:none",
                "-d", classes.toString(), source.toString());
            if (status != 0) throw new IllegalStateException("javac failed for " + kind);
            try (var output = new java.io.PrintWriter(Files.newBufferedWriter(classes.resolve("javap.txt")))) {
                if (javap.run(output, output, "-v", "-p", classes.resolve("DebugOracle.class").toString()) != 0)
                    throw new IllegalStateException("javap failed for " + kind);
            }
        }
    }

    private static void record(Path root, JarFile jar, String label, String name) throws Exception {
        JarEntry selected = jar.getJarEntry(name);
        Files.writeString(root.resolve(label + ".entry"), selected.getRealName());
        try (var bytes = jar.getInputStream(selected)) {
            Files.copy(bytes, root.resolve(label + ".class"));
        }
    }

    private static void pack(Path archive, String name, Path content) throws Exception {
        try (var jar = new JarOutputStream(Files.newOutputStream(archive))) {
            add(jar, name, content);
        }
    }

    private static void add(JarOutputStream jar, String name, Path content) throws Exception {
        jar.putNextEntry(new JarEntry(name));
        Files.copy(content, jar);
        jar.closeEntry();
    }
}
