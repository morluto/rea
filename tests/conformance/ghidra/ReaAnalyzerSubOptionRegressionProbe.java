import ghidra.app.util.headless.HeadlessScript;
import ghidra.program.model.listing.Program;

/** Independent readback oracle for the production analyzer sub-option pre-script. */
public final class ReaAnalyzerSubOptionRegressionProbe extends HeadlessScript {
    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 2 || arguments[0].isBlank()) {
            throw new IllegalArgumentException("Expected an option path and its expected value");
        }
        monitor.checkCancelled();
        String path = arguments[0];
        String value = getCurrentAnalysisOptionsAndValues(currentProgram).get(path);
        if (!arguments[1].equals(value)) {
            throw new IllegalStateException("Analyzer option " + path + " is " + value);
        }
        println("REA_ANALYZER_SUB_OPTION_OK " + path + "=" + value);
        println("REA_ANALYZER_SUB_OPTION_REPORT " +
            currentProgram.getOptions(Program.PROGRAM_INFO).getString("REA analyzer options", null));
    }
}
