import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;

import ghidra.app.plugin.core.analysis.AutoAnalysisManager;
import ghidra.app.services.Analyzer;
import ghidra.app.util.headless.HeadlessScript;
import ghidra.framework.options.OptionType;
import ghidra.framework.options.Options;
import ghidra.program.model.listing.Program;
import ghidra.util.classfinder.ClassSearcher;

/**
 * Set analyzer sub-options before default auto-analysis.
 *
 * The argument is the canonical JSON file REA wrote from
 * REA_GHIDRA_ANALYZER_OPTIONS. Every entry is resolved against the options
 * Ghidra registered for this program and converted to the option's own type
 * before any is set, so a rejected entry changes nothing. Each set value is
 * read back. An analyzer that is installed but not registered for this program
 * is recorded as not applicable; any other unknown name, unregistered option,
 * unsupported type or value that does not fit the type aborts the import. The
 * outcome is stored as a program property that the bridge reports during its
 * handshake.
 */
public final class ReaGhidraAnalyzerOptions extends HeadlessScript {
    static final String REPORT_OPTION = "REA analyzer options";
    private static final String SETTING = "REA_GHIDRA_ANALYZER_OPTIONS";
    private static final String FORMAT = "rea-ghidra-analyzer-options-v1";
    private static final Pattern DECIMAL = Pattern.compile("-?[0-9]+");
    private static final int ENUM_NAMES_SHOWN = 32;
    // A refusal is one console line that REA classifies only up to 4096
    // characters; the value is escaped again inside the marker's JSON.
    private static final int VALUE_CHARACTERS_SHOWN = 120;

    private record Entry(String analyzer, String option, JsonElement value) {
        String path() {
            return analyzer + Options.DELIMITER + option;
        }

        String label() {
            return analyzer + "." + option;
        }
    }

    private record Resolved(Entry entry, OptionType type, Object value) {}

    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 1 || arguments[0].isBlank()) {
            throw new IllegalArgumentException(
                "ReaGhidraAnalyzerOptions requires one " + SETTING + " file argument");
        }
        List<Entry> entries = readEntries(Path.of(arguments[0]));
        AutoAnalysisManager analysis = AutoAnalysisManager.getAnalysisManager(currentProgram);
        Options options = currentProgram.getOptions(Program.ANALYSIS_PROPERTIES);
        Set<String> installed = null;
        List<Resolved> resolved = new ArrayList<>();
        boolean[] applicable = new boolean[entries.size()];
        for (int index = 0; index < entries.size(); index++) {
            monitor.checkCancelled();
            Entry entry = entries.get(index);
            if (analysis.getAnalyzer(entry.analyzer()) == null) {
                if (installed == null) installed = installedAnalyzerNames();
                if (!installed.contains(entry.analyzer())) {
                    throw rejected("names " + entry.analyzer() +
                        ", which is not an analyzer in this Ghidra installation");
                }
                continue;
            }
            if (!options.isRegistered(entry.path())) {
                throw rejected("names option \"" + entry.option() + "\" of " + entry.analyzer() +
                    ", which Ghidra did not register for this program");
            }
            OptionType type = options.getType(entry.path());
            resolved.add(new Resolved(entry, type, convert(entry, type, options)));
            applicable[index] = true;
        }
        for (Resolved option : resolved) {
            monitor.checkCancelled();
            apply(options, option);
        }
        JsonArray report = new JsonArray();
        int next = 0;
        for (int index = 0; index < entries.size(); index++) {
            monitor.checkCancelled();
            Entry entry = entries.get(index);
            JsonObject outcome = new JsonObject();
            outcome.addProperty("analyzer", entry.analyzer());
            outcome.addProperty("option", entry.option());
            outcome.add("value", entry.value());
            if (!applicable[index]) {
                outcome.addProperty("status", "not_applicable");
                report.add(outcome);
                continue;
            }
            Resolved option = resolved.get(next++);
            Object effective = options.getObject(entry.path(), null);
            if (!Objects.equals(effective, option.value())) {
                throw new IllegalStateException(SETTING + " set " + entry.label() +
                    " to " + option.value() + ", but Ghidra reports " + effective);
            }
            outcome.addProperty("status", "applied");
            outcome.addProperty("type", option.type().name());
            outcome.addProperty("effective", options.getValueAsString(entry.path()));
            report.add(outcome);
        }
        JsonObject result = new JsonObject();
        result.addProperty("format", FORMAT);
        result.add("options", report);
        currentProgram.getOptions(Program.PROGRAM_INFO).setString(REPORT_OPTION, result.toString());
        println("REA analyzer options: " + result);
    }

    private static List<Entry> readEntries(Path path) throws Exception {
        JsonObject root = JsonParser.parseString(Files.readString(path, StandardCharsets.UTF_8))
            .getAsJsonObject();
        if (!FORMAT.equals(root.get("format").getAsString())) {
            throw new IllegalArgumentException(SETTING + " file has an unknown format");
        }
        List<Entry> entries = new ArrayList<>();
        for (JsonElement element : root.getAsJsonArray("options")) {
            JsonObject entry = element.getAsJsonObject();
            entries.add(new Entry(
                entry.get("analyzer").getAsString(),
                entry.get("option").getAsString(),
                entry.get("value")));
        }
        if (entries.isEmpty()) throw new IllegalArgumentException(SETTING + " file has no options");
        return entries;
    }

    /** The value as the registered option's own Java type; never a lossy conversion. */
    private static Object convert(Entry entry, OptionType type, Options options) {
        JsonPrimitive value = entry.value().getAsJsonPrimitive();
        try {
            switch (type) {
                case BOOLEAN_TYPE:
                    if (value.isBoolean()) return value.getAsBoolean();
                    break;
                case INT_TYPE:
                    if (value.isNumber()) return value.getAsBigDecimal().intValueExact();
                    break;
                case LONG_TYPE:
                    if (value.isNumber()) return value.getAsBigDecimal().longValueExact();
                    if (value.isString() && DECIMAL.matcher(value.getAsString()).matches()) {
                        return new BigDecimal(value.getAsString()).longValueExact();
                    }
                    break;
                case FLOAT_TYPE:
                    if (value.isNumber()) {
                        float number = value.getAsBigDecimal().floatValue();
                        if (Float.isFinite(number)) return number;
                    }
                    break;
                case DOUBLE_TYPE:
                    if (value.isNumber()) {
                        double number = value.getAsBigDecimal().doubleValue();
                        if (Double.isFinite(number)) return number;
                    }
                    break;
                case STRING_TYPE:
                    if (value.isString()) return value.getAsString();
                    break;
                case ENUM_TYPE:
                    return enumConstant(entry, value, options);
                default:
                    throw rejected("sets " + entry.label() + ", an option of type " + type.name() +
                        ", which REA cannot set");
            }
        } catch (ArithmeticException outOfRange) {
            // Falls through to the type mismatch below.
        }
        throw rejected("sets " + entry.label() + ", an option of type " + type.name() + ", to " +
            shown(value) + ", which does not fit that type");
    }

    private static Object enumConstant(Entry entry, JsonPrimitive value, Options options) {
        Object current = options.getObject(entry.path(), null);
        if (!(current instanceof Enum<?> constant)) {
            throw rejected("sets " + entry.label() +
                ", an option of type ENUM_TYPE without a current value, which REA cannot set");
        }
        Object[] constants = constant.getDeclaringClass().getEnumConstants();
        if (value.isString()) {
            for (Object candidate : constants) {
                if (((Enum<?>) candidate).name().equals(value.getAsString())) return candidate;
            }
        }
        List<String> names = new ArrayList<>();
        for (int index = 0; index < constants.length && index < ENUM_NAMES_SHOWN; index++) {
            names.add(((Enum<?>) constants[index]).name());
        }
        throw rejected("sets " + entry.label() + ", an option of type ENUM_TYPE, to " + shown(value) +
            "; use one of " + String.join(", ", names) +
            (constants.length > ENUM_NAMES_SHOWN ? ", ..." : ""));
    }

    @SuppressWarnings({ "unchecked", "rawtypes" })
    private static void apply(Options options, Resolved option) {
        String path = option.entry().path();
        Object value = option.value();
        switch (option.type()) {
            case BOOLEAN_TYPE -> options.setBoolean(path, (Boolean) value);
            case INT_TYPE -> options.setInt(path, (Integer) value);
            case LONG_TYPE -> options.setLong(path, (Long) value);
            case FLOAT_TYPE -> options.setFloat(path, (Float) value);
            case DOUBLE_TYPE -> options.setDouble(path, (Double) value);
            case STRING_TYPE -> options.setString(path, (String) value);
            case ENUM_TYPE -> options.setEnum(path, (Enum) value);
            default -> throw new IllegalStateException("unreachable option type " + option.type());
        }
    }

    /** The value as JSON, shortened so the refusal stays one classifiable line. */
    private static String shown(JsonPrimitive value) {
        String json = value.toString();
        return json.length() <= VALUE_CHARACTERS_SHOWN
            ? json
            : json.substring(0, VALUE_CHARACTERS_SHOWN) + "... (" + json.length() + " characters)";
    }

    /** REA classifies this marker as a configuration error naming the setting. */
    private static IllegalArgumentException rejected(String constraint) {
        JsonObject rejection = new JsonObject();
        rejection.addProperty("setting", SETTING);
        rejection.addProperty("constraint", constraint);
        return new IllegalArgumentException("REA setting rejected: " + rejection);
    }

    /** The same analyzer universe AutoAnalysisManager filters by canAnalyze(program). */
    private static Set<String> installedAnalyzerNames() {
        Set<String> names = new HashSet<>();
        for (Analyzer analyzer : ClassSearcher.getInstances(Analyzer.class)) {
            names.add(analyzer.getName());
        }
        return names;
    }
}
