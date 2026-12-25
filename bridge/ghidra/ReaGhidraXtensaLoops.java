import com.google.gson.JsonObject;
import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSet;
import ghidra.program.model.lang.Register;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.Program;
import ghidra.program.model.listing.ProgramContext;
import ghidra.program.model.symbol.RefType;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceManager;
import ghidra.program.model.symbol.SourceType;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

public final class ReaGhidraXtensaLoops extends GhidraScript {
  static final String REPORT_KEY = "REA Xtensa hardware loops";
  static final String POLICY = "loop-back-v1";
  private static final Set<String> LOOPS = Set.of("loop", "loopgtz", "loopnez");

  private record Loop(Instruction start, Address body, Instruction last) {
    boolean returns() {
      return last != null && Arrays.asList(last.getFlows()).contains(body);
    }
  }

  @Override
  public void run() throws Exception {
    String[] arguments = getScriptArgs();
    if (arguments.length != 1 || !POLICY.equals(arguments[0]))
      throw new IllegalArgumentException("Hardware loops require the policy " + POLICY);
    String processor = currentProgram.getLanguage().getProcessor().toString();
    if (!processor.equals("Xtensa"))
      throw new IllegalStateException("Hardware loops require an Xtensa program, not " + processor);
    List<Loop> loops = loopsIn(currentProgram);
    Register state = register("PS");
    Set<Function> owners = new HashSet<>();
    int returning = 0;
    for (Loop loop : loops) {
      monitor.checkCancelled();
      if (!loop.returns() && !close(loop)) continue;
      returning += 1;
      Function owner = getFunctionContaining(loop.start().getMinAddress());
      if (owner != null) owners.add(owner);
    }
    for (Function owner : owners) {
      Address entry = owner.getEntryPoint();
      currentProgram.getProgramContext().setValue(state, entry, entry, BigInteger.ZERO);
    }
    JsonObject report = new JsonObject();
    report.addProperty("policy", POLICY);
    report.addProperty("loops", loops.size());
    report.addProperty("returning", returning);
    currentProgram.getOptions(Program.PROGRAM_INFO).setString(REPORT_KEY, report.toString());
    println("REA Xtensa hardware loops: loops=" + loops.size() + " returning=" + returning);
  }

  static boolean runsOnceInPseudocode(Instruction instruction) {
    return LOOPS.contains(instruction.getMnemonicString()) && !loopAt(instruction).returns();
  }

  private static Loop loopAt(Instruction instruction) {
    Address body = instruction.getMaxAddress().next();
    Address end = instruction.getAddress(1);
    Instruction last =
        end == null ? null : instruction.getProgram().getListing().getInstructionBefore(end);
    boolean isWhole =
        last != null
            && body != null
            && last.getMinAddress().compareTo(body) >= 0
            && end.equals(last.getMaxAddress().next());
    return new Loop(instruction, body, isWhole ? last : null);
  }

  private static List<Loop> loopsIn(Program program) {
    List<Loop> loops = new ArrayList<>();
    for (Instruction instruction : program.getListing().getInstructions(true))
      if (LOOPS.contains(instruction.getMnemonicString())) loops.add(loopAt(instruction));
    return loops;
  }

  private boolean close(Loop loop) throws Exception {
    if (loop.last() == null) return false;
    Address at = loop.last().getMinAddress();
    Address end = loop.last().getMaxAddress();
    String decoded = loop.last().toString();
    Reference[] kept = loop.last().getReferencesFrom();
    if (redecode(at, end, true) && decoded.equals(getInstructionAt(at).toString())) {
      restore(kept);
      currentProgram
          .getReferenceManager()
          .addMemoryReference(
              at, loop.body(), RefType.CONDITIONAL_COMPUTED_JUMP, SourceType.ANALYSIS, -1);
      return true;
    }
    if (!redecode(at, end, false))
      throw new IllegalStateException("The instruction at " + at + " no longer decodes");
    restore(kept);
    return false;
  }

  private boolean redecode(Address at, Address end, boolean loopsBack) throws Exception {
    currentProgram.getListing().clearCodeUnits(at, end, false);
    ProgramContext context = currentProgram.getProgramContext();
    context.setValue(
        register("loopMode"), at, at, loopsBack ? BigInteger.ONE : BigInteger.ZERO);
    context.setValue(register("loopEnd"), at, at, BigInteger.ZERO);
    new DisassembleCommand(at, new AddressSet(at, end), false).applyTo(currentProgram, monitor);
    Instruction instruction = getInstructionAt(at);
    return instruction != null && instruction.getMaxAddress().equals(end);
  }

  private void restore(Reference[] kept) {
    ReferenceManager references = currentProgram.getReferenceManager();
    for (Reference reference : kept) references.addReference(reference);
  }

  private Register register(String name) {
    Register register = currentProgram.getRegister(name);
    if (register == null)
      throw new IllegalStateException("Ghidra's Xtensa language has no register " + name);
    return register;
  }
}
