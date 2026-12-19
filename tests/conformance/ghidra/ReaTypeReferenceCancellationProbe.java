//@category REA Verification

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import generic.jar.ResourceFile;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.script.GhidraScript;
import ghidra.app.script.GhidraScriptUtil;
import ghidra.app.util.headless.HeadlessAnalyzer;
import ghidra.app.util.headless.HeadlessScript;
import ghidra.framework.Application;
import ghidra.program.flatapi.FlatProgramAPI;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Data;
import ghidra.program.model.listing.Function;
import ghidra.util.task.TaskMonitor;
import ghidra.util.task.TaskMonitorAdapter;
import java.io.BufferedWriter;
import java.io.File;
import java.io.StringWriter;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

public class ReaTypeReferenceCancellationProbe extends GhidraScript {
    private final JsonArray checks = new JsonArray();

    private void require(String name, boolean condition) {
        if (!condition) throw new IllegalStateException("Type-reference cancellation assertion failed: " + name);
        checks.add(name);
    }

    private static Field field(Class<?> owner, String name) throws Exception {
        Field selected = owner.getDeclaredField(name);
        selected.setAccessible(true);
        return selected;
    }

    private GhidraScript bridge(File directory) throws Exception {
        ResourceFile source = GhidraScriptUtil.findScriptByName("ReaGhidraBridge.java");
        File expected = new File(directory, "ReaGhidraBridge.java").getCanonicalFile();
        require("exact_bridge_source", source != null &&
            expected.equals(new File(source.getAbsolutePath()).getCanonicalFile()));
        GhidraScript result = GhidraScriptUtil.getProvider(source).getScriptInstance(source, errorWriter);
        result.set(getState(), getControls());
        Method headless = HeadlessScript.class.getDeclaredMethod("setHeadlessInstance", HeadlessAnalyzer.class);
        headless.setAccessible(true);
        headless.invoke(result, HeadlessAnalyzer.getInstance());
        return result;
    }

    private static String address(Address value) {
        return "0x" + Long.toUnsignedString(value.getOffset(), 16);
    }

    private static final class StopAfterOne extends TaskMonitorAdapter {
        boolean insideDecompiler;
        boolean completedDecompiler;
        StopAfterOne() { super(true); }
        @Override public void setProgress(long value) {
            super.setProgress(value);
            if (completedDecompiler && !insideDecompiler && value == 1) cancel();
        }
    }

    private static List<JsonElement> rows(JsonObject value, String procedure) {
        List<JsonElement> result = new ArrayList<>();
        for (JsonElement item : value.getAsJsonArray("references")) {
            JsonObject row = item.getAsJsonObject();
            if (!row.get("procedure").isJsonNull() &&
                procedure.equals(row.getAsJsonObject("procedure").get("address").getAsString()))
                result.add(item);
        }
        return result;
    }

    private void requireNestedUnionsSearchedOnce(Method search, GhidraScript bridge, Object descriptor) throws Exception {
        java.util.Set<Address> storage = new java.util.LinkedHashSet<>();
        for (String name : List.of("nested_union_storage", "_nested_union_storage"))
            for (ghidra.program.model.symbol.Symbol symbol : currentProgram.getSymbolTable().getGlobalSymbols(name))
                storage.add(symbol.getAddress());
        require("unique_nested_union_storage", storage.size() == 1);
        Address location = storage.iterator().next();
        ghidra.program.model.data.DataTypeManager types = currentProgram.getDataTypeManager();
        int transaction = currentProgram.startTransaction("REA nested union probe");
        try {
            ghidra.program.model.data.Union leaf = (ghidra.program.model.data.Union) types.resolve(
                new ghidra.program.model.data.UnionDataType("ReaProbeNest0"), null);
            leaf.add(ghidra.program.model.data.UnsignedIntegerDataType.dataType, "leaf", null);
            leaf.add(ghidra.program.model.data.UnsignedIntegerDataType.dataType, "other", null);
            List<ghidra.program.model.data.Union> levels = new ArrayList<>(List.of(leaf));
            for (int level = 1; level <= 40; level++)
                levels.add((ghidra.program.model.data.Union) types.resolve(
                    new ghidra.program.model.data.UnionDataType("ReaProbeNest" + level), null));
            for (int level = levels.size() - 1; level > 0; level--) {
                levels.get(level).add(levels.get(level - 1), "left", null);
                levels.get(level).add(levels.get(level - 1), "right", null);
            }
            ghidra.program.model.data.DataType outer = levels.get(levels.size() - 1);
            currentProgram.getListing().clearCodeUnits(location, location.add(outer.getLength() - 1), false);
            currentProgram.getListing().createData(location, outer);
            JsonObject query = new JsonObject();
            query.add("document", JsonNull.INSTANCE);
            query.addProperty("type", leaf.getPathName());
            query.addProperty("field", "leaf");
            query.add("procedure", JsonNull.INSTANCE);
            query.addProperty("discover_types", false);
            query.addProperty("max_functions", 1);
            query.addProperty("max_references", 100);
            query.addProperty("limit", 100);
            query.add("cursor", JsonNull.INSTANCE);
            JsonObject result = (JsonObject) search.invoke(bridge, query, descriptor);
            require("overlapping_nested_unions_searched_once",
                result.getAsJsonArray("references").asList().stream().anyMatch(item -> {
                    JsonObject row = item.getAsJsonObject();
                    return row.get("address").getAsString().equals(address(location)) &&
                        row.get("source").getAsString().equals("listing-typed-data") &&
                        row.get("access").getAsString().equals("declaration");
                }));
        } finally {
            currentProgram.endTransaction(transaction, false);
        }
    }

    @Override public void run() throws Exception {
        String[] args = getScriptArgs();
        if (args.length != 2) throw new IllegalArgumentException("Expected bridge directory and target SHA-256");
        File directory = new File(args[0]).getCanonicalFile();
        GhidraScript bridge = bridge(directory);
        Class<?> type = bridge.getClass();
        field(type, "sessionDefaultAddressSpace").set(null,
            currentProgram.getAddressFactory().getDefaultAddressSpace());
        field(type, "decompileTimeoutSeconds").setInt(bridge, 30);
        Method initialize = type.getDeclaredMethod("initializeDecompiler");
        initialize.setAccessible(true);
        initialize.invoke(bridge);
        Field decompiler = field(type, "decompiler");
        Field cache = field(type, "decompileResults");
        Field monitorField = field(FlatProgramAPI.class, "monitor");
        DecompInterface real = (DecompInterface) decompiler.get(bridge);
        try {
            TaskMonitor original = (TaskMonitor) monitorField.get(bridge);

            Class<?> descriptorType = Class.forName(type.getName() + "$SessionDescriptor", true, type.getClassLoader());
            Constructor<?> constructor = descriptorType.getDeclaredConstructor(
                String.class, String.class, String.class, String.class,
                String.class, String.class, String.class, JsonArray.class,
                int.class, boolean.class, long.class, String.class, List.class);
            constructor.setAccessible(true);
            Object descriptor = constructor.newInstance("unix-socket", "probe", "probe-token",
                "type-reference-cancel-probe", args[1], Application.getApplicationVersion(),
                "0".repeat(64), new JsonArray(), 30, false, 0L, args[1], List.of());
            Method search = type.getDeclaredMethod("findNativeTypeReferences", JsonObject.class, descriptorType);
            search.setAccessible(true);
            java.util.Set<Address> locations = new java.util.LinkedHashSet<>();
            for (String name : List.of("bits", "_bits"))
                for (ghidra.program.model.symbol.Symbol symbol : currentProgram.getSymbolTable().getGlobalSymbols(name))
                    locations.add(symbol.getAddress());
            require("unique_bits_symbol", locations.size() == 1);
            Address location = locations.iterator().next();
            Data data = currentProgram.getListing().getDataAt(location);
            require("typed_bits", data != null && data.getDataType().getName().contains("Bits"));
            JsonObject query = new JsonObject();
            query.add("document", JsonNull.INSTANCE);
            query.addProperty("type", data.getDataType().getPathName());
            query.add("field", JsonNull.INSTANCE);
            query.add("procedure", JsonNull.INSTANCE);
            query.addProperty("discover_types", false);
            query.addProperty("max_functions", 64);
            query.addProperty("max_references", 10_000);
            query.addProperty("limit", 1000);
            query.add("cursor", JsonNull.INSTANCE);
            try {
                JsonObject baseline = (JsonObject) search.invoke(bridge, query, descriptor);
                require("multiple_candidates", baseline.getAsJsonObject("coverage").get("candidate_functions").getAsInt() > 1);
                require("complete_baseline", baseline.getAsJsonObject("coverage").get("complete").getAsBoolean());
                ((Map<?, ?>) cache.get(bridge)).clear();
                StopAfterOne stopping = new StopAfterOne();
                List<Function> completed = new ArrayList<>();
                DecompInterface observing = new DecompInterface() {
                    @Override public DecompileResults decompileFunction(Function function, int timeout, TaskMonitor supplied) {
                        stopping.insideDecompiler = true;
                        try {
                            DecompileResults result = real.decompileFunction(function, timeout, supplied);
                            if (!result.decompileCompleted() || result.getCCodeMarkup() == null)
                                throw new IllegalStateException("Fixture function did not decompile");
                            completed.add(function);
                            stopping.completedDecompiler = true;
                            return result;
                        } finally {
                            stopping.insideDecompiler = false;
                        }
                    }
                };
                monitorField.set(bridge, stopping);
                decompiler.set(bridge, observing);
                Throwable failure;
                try {
                    search.invoke(bridge, query, descriptor);
                    throw new IllegalStateException("Expected cancellation");
                } catch (InvocationTargetException wrapped) {
                    failure = wrapped.getCause();
                }
                require("native_request_cancelled",
                    failure.getClass().getSimpleName().equals("RequestFailure") &&
                    field(failure.getClass(), "code").get(failure).equals("request_cancelled"));
                JsonObject partial = (JsonObject) field(failure.getClass(), "partialResult").get(failure);
                require("partial_present", partial != null);
                require("partial_kind", partial.get("kind").getAsString().equals("native-type-reference-partial"));
                require("unknown_total_and_no_cursor",
                    partial.get("total_references").isJsonNull() && partial.get("next_cursor").isJsonNull());
                require("listing_retained", partial.getAsJsonArray("references").asList().stream().anyMatch(item -> {
                    JsonObject row = item.getAsJsonObject();
                    return row.get("address").getAsString().equals(address(location)) &&
                        row.get("source").getAsString().equals("listing-typed-data");
                }));
                require("one_real_function_completed", completed.size() == 1);
                List<JsonElement> expectedRows = rows(baseline, address(completed.get(0).getEntryPoint()));
                require("completed_function_has_code_access", expectedRows.stream().anyMatch(item ->
                    !item.getAsJsonObject().get("access").getAsString().equals("declaration")));
                require("completed_function_rows_retained",
                    rows(partial, address(completed.get(0).getEntryPoint())).equals(expectedRows));
                JsonObject coverage = partial.getAsJsonObject("coverage");
                require("coverage_decompilation", coverage.get("stage").getAsString().equals("decompilation"));
                require("listing_complete", coverage.get("listing_searched").getAsBoolean());
                require("one_examined", coverage.get("functions_examined").getAsInt() == 1);
                require("remaining_are_unexamined", coverage.get("functions_unexamined").getAsInt() > 0);
                require("no_false_budget_or_failure",
                    coverage.get("functions_skipped_budget").getAsInt() == 0 &&
                    coverage.get("functions_failed").getAsInt() == 0 && !coverage.get("complete").getAsBoolean());
                require("all_observed_rows_delivered",
                    partial.get("omitted_observed_references").getAsInt() == 0 &&
                    partial.get("observed_references").getAsInt() == partial.getAsJsonArray("references").size());
                StringWriter serialized = new StringWriter();
                BufferedWriter writer = new BufferedWriter(serialized);
                Method write = type.getDeclaredMethod("writeFailure", BufferedWriter.class, int.class, failure.getClass());
                write.setAccessible(true);
                write.invoke(bridge, writer, 1, failure);
                writer.flush();
                JsonObject envelope = com.google.gson.JsonParser.parseString(serialized.toString()).getAsJsonObject();
                require("wire_partial_retained", envelope.getAsJsonObject("error").getAsJsonObject("partial_result").equals(partial));

                monitorField.set(bridge, original);
                decompiler.set(bridge, real);
                ((Map<?, ?>) cache.get(bridge)).clear();
                JsonObject recovered = (JsonObject) search.invoke(bridge, query, descriptor);
                require("same_session_recovers", recovered.getAsJsonArray("references").equals(baseline.getAsJsonArray("references")));
                requireNestedUnionsSearchedOnce(search, bridge, descriptor);
                JsonObject report = new JsonObject();
                report.addProperty("status", "passed");
                report.addProperty("ghidra_version", Application.getApplicationVersion());
                report.addProperty("target_sha256", currentProgram.getExecutableSHA256());
                report.addProperty("bridge_sha256", HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(Files.readAllBytes(new File(directory, "ReaGhidraBridge.java").toPath()))));
                report.add("checks", checks);
                println("REA_TYPE_REFERENCE_CANCEL_PROBE_JSON " + report);
            } finally {
                monitorField.set(bridge, original);
                decompiler.set(bridge, real);
                ((Map<?, ?>) cache.get(bridge)).clear();
            }
        } finally {
            real.dispose();
        }
    }
}
