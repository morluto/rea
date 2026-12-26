import ghidra.app.script.GhidraScript;
import ghidra.program.model.data.DataTypeConflictHandler;
import ghidra.program.model.data.FunctionDefinition;
import ghidra.program.model.data.FunctionDefinitionDataType;
import ghidra.program.model.lang.CompilerSpec;
import ghidra.program.model.listing.Function;

public class ReaGhidraArmBaseFloatProbe extends GhidraScript {
  private static final String VFP = "__stdcall";
  private static final String SOFTFP = "__stdcall_softfp";

  @Override
  public void run() throws Exception {
    Function base = requireFunction("rea_arm_compatibility");
    Function explicit = requireFunction("rea_arm_explicit_vfp");
    base.setCallingConvention(CompilerSpec.CALLING_CONVENTION_default);
    explicit.setCallingConvention(VFP);
    FunctionDefinition baseType = addDefinition("rea_probe_base_type",
        CompilerSpec.CALLING_CONVENTION_default);
    FunctionDefinition explicitType = addDefinition("rea_probe_explicit_type", VFP);

    runScript("ReaGhidraArmBaseFloat.java");

    requireConvention(base.getName(), base.getCallingConventionName(), SOFTFP);
    requireConvention(explicit.getName(), explicit.getCallingConventionName(), VFP);
    requireConvention(baseType.getName(), baseType.getCallingConventionName(), SOFTFP);
    requireConvention(explicitType.getName(), explicitType.getCallingConventionName(), VFP);
    println("REA ARM convention preservation passed");
  }

  private Function requireFunction(String name) {
    for (Function function : currentProgram.getFunctionManager().getFunctions(true)) {
      if (name.equals(function.getName())) return function;
    }
    throw new IllegalStateException("Missing ARM fixture function " + name);
  }

  private FunctionDefinition addDefinition(String name, String convention) throws Exception {
    var manager = currentProgram.getDataTypeManager();
    var prototype = new FunctionDefinitionDataType(name, manager);
    prototype.setCallingConvention(convention);
    return (FunctionDefinition) manager.addDataType(prototype, DataTypeConflictHandler.DEFAULT_HANDLER);
  }

  private static void requireConvention(String name, String actual, String expected) {
    if (!expected.equals(actual))
      throw new IllegalStateException(name + " uses " + actual + ", expected " + expected);
  }
}
