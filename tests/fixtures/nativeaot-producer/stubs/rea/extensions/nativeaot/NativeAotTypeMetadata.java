package rea.extensions.nativeaot;
import com.google.gson.JsonObject;
import ghidra.program.model.data.DataType;
import ghidra.program.model.listing.Program;
import ghidra.util.task.TaskMonitor;
import java.util.Map;
import nativeaot.objectmodel.MethodTable;
import nativeaot.objectmodel.MethodTableManager;
final class NativeAotTypeMetadata {
    static JsonObject describe(
            Program program,
            MethodTableManager manager,
            Map<String, MethodTable> tablesByTypePath,
            NativeAotDirectory.Located located,
            DataType type,
            JsonObject report,
            JsonObject derivedRange,
            TaskMonitor monitor) {
        return null;
    }
}
