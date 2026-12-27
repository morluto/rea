import ghidra.app.plugin.core.analysis.StoredAnalyzerTimes;
import ghidra.app.util.headless.HeadlessScript;

public final class ReaAnalyzerRunProbe extends HeadlessScript {
    @Override
    public void run() throws Exception {
        String[] arguments = getScriptArgs();
        if (arguments.length != 1 || arguments[0].isBlank()) {
            throw new IllegalArgumentException("Expected one analyzer name");
        }
        StoredAnalyzerTimes times = StoredAnalyzerTimes.getStoredAnalyzerTimes(currentProgram);
        if (times.isEmpty()) throw new IllegalStateException("Ghidra recorded no analyzer runs");
        println("REA_ANALYZER_RUN " + arguments[0] + "=" + (times.getTime(arguments[0]) != null));
    }
}
