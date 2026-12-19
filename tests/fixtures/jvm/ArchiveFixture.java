import java.nio.file.Files;
import java.nio.file.Path;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import javax.tools.ToolProvider;

public class ArchiveFixture {
    private static final String ENTRY = "example/Version.class";

    public static void main(String[] args) throws Exception {
        Path root = Files.createDirectory(Path.of(args[0]));
        Path source = Files.writeString(root.resolve("Version.java"),
            "package example; public final class Version { public int value() { return 42; } }");
        Path library = root.resolve("library.jar");
        Manifest manifest = new Manifest();
        manifest.getMainAttributes().putValue("Manifest-Version", "1.0");
        manifest.getMainAttributes().putValue("Multi-Release", "true");
        try (var jar = new JarOutputStream(Files.newOutputStream(library), manifest)) {
            for (int release : new int[]{8, 11, 21}) {
                String version = Integer.toString(release);
                Path classes = Files.createDirectory(root.resolve(version));
                int status = ToolProvider.getSystemJavaCompiler().run(null, null, null,
                    "-proc:none", "--release", version, "-d", classes.toString(), source.toString());
                if (status != 0) throw new IllegalStateException("javac failed for " + release);
                String prefix = release == 8 ? "" : "META-INF/versions/" + release + "/";
                add(jar, prefix + ENTRY, classes.resolve(ENTRY));
            }
            jar.putNextEntry(new JarEntry("META-INF/versions/17/" + ENTRY + "/"));
            jar.closeEntry();
        }

        for (String release : new String[]{"8", "11", "17", "21"}) {
            try (var jar = new JarFile(library.toFile(), false, JarFile.OPEN_READ, Runtime.Version.parse(release))) {
                JarEntry selected = jar.getJarEntry(ENTRY);
                Files.writeString(root.resolve(release + ".entry"), selected.getRealName());
                try (var bytes = jar.getInputStream(selected)) {
                    Files.copy(bytes, root.resolve(release + ".class"));
                }
            }
        }
        pack(root.resolve("desktop.jar"), "lib/library.jar", library);
        Path war = root.resolve("app.war");
        try (var jar = new JarOutputStream(Files.newOutputStream(war))) {
            add(jar, "WEB-INF/classes/" + ENTRY, root.resolve("8.class"));
            add(jar, "WEB-INF/lib/library.jar", library);
        }
        pack(root.resolve("server.ear"), "app.war", war);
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
