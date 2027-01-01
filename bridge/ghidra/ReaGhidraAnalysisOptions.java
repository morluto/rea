import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import ghidra.app.plugin.core.analysis.AutoAnalysisManager;
import ghidra.app.services.Analyzer;
import ghidra.app.util.headless.HeadlessScript;
import ghidra.program.model.listing.Program;
import ghidra.util.classfinder.ClassSearcher;

public final class ReaGhidraAnalysisOptions extends HeadlessScript {
    static final String REPORT_OPTION = "REA disabled analyzers";
    private static final String SETTING = "REA_GHIDRA_DISABLED_ANALYZERS";
    private static final int MAX_LIST_BYTES = 8192;

    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 1 || arguments[0].isBlank()) {
            throw new IllegalArgumentException(
                "ReaGhidraAnalysisOptions requires one " + SETTING + " file path argument");
        }
        Path path = Path.of(arguments[0]);
        if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException(
                "ReaGhidraAnalysisOptions " + SETTING + " file is not a regular file");
        }
        if (Files.size(path) > MAX_LIST_BYTES) {
            throw new IllegalArgumentException(
                "ReaGhidraAnalysisOptions " + SETTING + " file exceeds " + MAX_LIST_BYTES + " bytes");
        }
        List<String> names = new ArrayList<>();
        for (String line : Files.readString(path, StandardCharsets.UTF_8).split("\\r?\\n")) {
            String trimmed = line.trim();
            if (!trimmed.isEmpty()) names.add(trimmed);
        }
        if (names.isEmpty()) {
            throw new IllegalArgumentException(
                "ReaGhidraAnalysisOptions " + SETTING + " file must list at least one analyzer name");
        }
        boolean[] registered = new boolean[names.size()];
        AutoAnalysisManager analysis = AutoAnalysisManager.getAnalysisManager(currentProgram);
        Map<String, String> options = getCurrentAnalysisOptionsAndValues(currentProgram);
        Set<String> installed = null;
        for (int index = 0; index < names.size(); index++) {
            monitor.checkCancelled();
            String name = names.get(index);
            if (analysis.getAnalyzer(name) != null) {
                if (!options.containsKey(name)) {
                    throw new IllegalStateException(SETTING + " names " + name +
                        ", which Ghidra registered for this program without an enablement option");
                }
                registered[index] = true;
                continue;
            }
            if (installed == null) installed = installedAnalyzerNames();
            if (!installed.contains(name)) {
                throw rejected(SETTING, "names " + name + ", which is not an analyzer in this Ghidra installation");
            }
        }
        for (int index = 0; index < names.size(); index++) {
            monitor.checkCancelled();
            if (registered[index]) setAnalysisOption(currentProgram, names.get(index), "false");
        }
        options = getCurrentAnalysisOptionsAndValues(currentProgram);
        JsonArray analyzers = new JsonArray();
        for (int index = 0; index < names.size(); index++) {
            monitor.checkCancelled();
            String name = names.get(index);
            if (registered[index] && !"false".equals(options.get(name))) {
                throw new IllegalStateException(SETTING + " names " + name +
                    ", which remained enabled for this program");
            }
            JsonObject analyzer = new JsonObject();
            analyzer.addProperty("name", name);
            analyzer.addProperty("status", registered[index] ? "disabled" : "not_applicable");
            analyzers.add(analyzer);
        }
        JsonObject report = new JsonObject();
        report.addProperty("format", "rea-ghidra-disabled-analyzers-v1");
        report.add("analyzers", analyzers);
        currentProgram.getOptions(Program.PROGRAM_INFO).setString(REPORT_OPTION, report.toString());
        println("REA disabled analyzers: " + report);
    }

    static IllegalArgumentException rejected(String setting, String constraint) {
        JsonObject rejection = new JsonObject();
        rejection.addProperty("setting", setting);
        rejection.addProperty("constraint", constraint);
        return new IllegalArgumentException("REA setting rejected: " + rejection);
    }

    static Set<String> installedAnalyzerNames() {
        Set<String> names = new HashSet<>();
        for (Analyzer analyzer : ClassSearcher.getInstances(Analyzer.class)) {
            names.add(analyzer.getName());
        }
        return names;
    }
}
