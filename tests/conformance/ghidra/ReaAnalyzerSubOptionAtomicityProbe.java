import ghidra.app.util.headless.HeadlessScript;

/**
 * Runs the production analyzer sub-option pre-script on a file it must refuse,
 * then reads back a valid entry of that file in the same program, so a script
 * that set earlier entries before refusing a later one fails this probe.
 */
public final class ReaAnalyzerSubOptionAtomicityProbe extends HeadlessScript {
    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 3) {
            throw new IllegalArgumentException(
                "Expected an options file, an option path and its unchanged value");
        }
        String refusal = null;
        try {
            runScript("ReaGhidraAnalyzerOptions.java", new String[] { arguments[0] });
        } catch (Exception failure) {
            for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
                String message = cause.getMessage();
                if (message != null && message.contains("REA setting rejected: ")) refusal = message;
            }
            if (refusal == null) throw failure;
        }
        if (refusal == null) throw new IllegalStateException("The options file was not refused");
        monitor.checkCancelled();
        String value = getCurrentAnalysisOptionsAndValues(currentProgram).get(arguments[1]);
        if (!arguments[2].equals(value)) {
            throw new IllegalStateException("Refused file changed " + arguments[1] + " to " + value);
        }
        println("REA_ANALYZER_SUB_OPTION_UNCHANGED " + arguments[1] + "=" + value);
    }
}
