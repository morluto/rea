import com.google.gson.Gson;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.Parameter;
import java.util.ArrayList;
import java.util.List;

public class ReaGhidraArmFreshImportProbe extends GhidraScript {
  @Override
  public void run() throws Exception {
    report("imported");
    runScript("ReaGhidraArmBaseFloat.java");
    report("assigned");
  }

  private void report(String phase) {
    for (Function function : currentProgram.getFunctionManager().getFunctions(true)) {
      List<String> parameters = new ArrayList<>();
      for (Parameter parameter : function.getParameters())
        parameters.add(parameter.getVariableStorage().toString());
      println("REA ARM storage: " + new Gson().toJson(List.of(
          phase, function.getName(), function.getCallingConventionName(),
          function.getReturn().getVariableStorage().toString(), parameters)));
    }
  }
}
