import com.google.gson.JsonParser;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.data.DataType;
import ghidra.program.model.data.FunctionDefinition;
import ghidra.program.model.data.FunctionDefinitionDataType;
import ghidra.program.model.lang.CompilerSpec;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.Program;
import ghidra.util.exception.InvalidInputException;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

public final class ReaGhidraArmBaseFloat extends GhidraScript {
  static final String REPORT_KEY = "REA ARM calling convention";
  static final String POLICY = "softfp-prototype-v1";
  static final String PROTOTYPE = "__stdcall_softfp";
  static final String ENTRY_PROTOTYPE = "processEntry";

  static void applyDefault(Program program, FunctionDefinitionDataType definition)
      throws InvalidInputException {
    String report = program.getOptions(Program.PROGRAM_INFO).getString(REPORT_KEY, null);
    if (report == null ||
        !POLICY.equals(JsonParser.parseString(report).getAsJsonObject().get("policy").getAsString()))
      return;
    String convention = definition.getCallingConventionName();
    if (!CompilerSpec.isUnknownCallingConvention(convention) &&
        !CompilerSpec.CALLING_CONVENTION_default.equals(convention)) return;
    definition.setCallingConvention(PROTOTYPE);
    if (!PROTOTYPE.equals(definition.getCallingConventionName()))
      throw new IllegalStateException(
          "REA softfp prototype did not apply to " + definition.getPathName());
  }

  @Override
  public void run() throws Exception {
    String processor = currentProgram.getLanguage().getProcessor().toString();
    if (!processor.equals("ARM"))
      throw new IllegalStateException(
          "REA softfp prototype requires an ARM program, not " + processor);
    if (currentProgram.getCompilerSpec().getCallingConvention(PROTOTYPE) == null)
      throw new IllegalStateException(
          "The compiler specification of this program defines no " + PROTOTYPE + " prototype");
    List<Function> callables = new ArrayList<>();
    currentProgram.getFunctionManager().getFunctions(true).forEach(callables::add);
    currentProgram.getFunctionManager().getExternalFunctions().forEach(callables::add);
    int functions = 0;
    for (Function function : callables) {
      if (function.isThunk() || ENTRY_PROTOTYPE.equals(function.getCallingConventionName()))
        continue;
      function.setCallingConvention(PROTOTYPE);
      if (!PROTOTYPE.equals(function.getCallingConventionName()))
        throw new IllegalStateException(
            "REA softfp prototype did not apply to " + function.getName(true));
      functions += 1;
    }
    int definitions = 0;
    Iterator<DataType> types = currentProgram.getDataTypeManager().getAllDataTypes();
    while (types.hasNext()) {
      if (!(types.next() instanceof FunctionDefinition definition)) continue;
      definition.setCallingConvention(PROTOTYPE);
      if (!PROTOTYPE.equals(definition.getCallingConventionName()))
        throw new IllegalStateException(
            "REA softfp prototype did not apply to " + definition.getPathName());
      definitions += 1;
    }
    currentProgram.getOptions(Program.PROGRAM_INFO).setString(
        REPORT_KEY,
        "{\"policy\":\"" + POLICY + "\",\"functions\":" + functions +
            ",\"definitions\":" + definitions + "}");
    println("REA ARM softfp prototype: functions=" + functions + " definitions=" + definitions);
  }
}
