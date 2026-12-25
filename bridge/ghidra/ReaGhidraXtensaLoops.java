import com.google.gson.JsonObject;
import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSet;
import ghidra.program.model.lang.Register;
import ghidra.program.model.listing.FlowOverride;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionManager;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.Listing;
import ghidra.program.model.listing.Program;
import ghidra.program.model.listing.ProgramContext;
import ghidra.program.model.pcode.PcodeOp;
import ghidra.program.model.pcode.Varnode;
import ghidra.program.model.symbol.FlowType;
import ghidra.program.model.symbol.RefType;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceManager;
import ghidra.program.model.symbol.SourceType;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class ReaGhidraXtensaLoops extends GhidraScript {
  static final String REPORT_KEY = "REA Xtensa hardware loops";
  static final String POLICY = "loop-back-v1";
  private static final Set<String> LOOPS = Set.of("loop", "loopgtz", "loopnez");
  private static final int PADDING_BYTES = 3;
  private static final Set<String> LOOP_REGISTERS = Set.of("LBEG", "LEND", "LCOUNT");

  private record Loop(Address body, Address end, Instruction last) {
    boolean repeats() {
      return last != null
          && Arrays.asList(last.getFlows()).contains(body)
          && jumpsToLoopStart(last);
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
    List<Loop> loops = new ArrayList<>();
    Map<Address, Integer> ends = new HashMap<>();
    for (Instruction instruction : currentProgram.getListing().getInstructions(true)) {
      monitor.checkCancelled();
      if (!LOOPS.contains(instruction.getMnemonicString())) continue;
      Loop loop = loopAt(instruction);
      loops.add(loop);
      if (loop.end() != null) ends.merge(loop.end(), 1, Integer::sum);
    }
    int repeating = 0;
    for (Loop loop : loops) {
      monitor.checkCancelled();
      if (loop.repeats() || (canRepeat(loop) && ends.get(loop.end()) == 1 && connect(loop)))
        repeating += 1;
    }
    JsonObject report = new JsonObject();
    report.addProperty("policy", POLICY);
    report.addProperty("loops", loops.size());
    report.addProperty("repeating", repeating);
    currentProgram.getOptions(Program.PROGRAM_INFO).setString(REPORT_KEY, report.toString());
    println("REA Xtensa hardware loops: loops=" + loops.size() + " repeating=" + repeating);
  }

  static boolean lacksRepeat(Instruction instruction) {
    return LOOPS.contains(instruction.getMnemonicString()) && !loopAt(instruction).repeats();
  }

  private static Loop loopAt(Instruction loop) {
    Address body = loop.getMaxAddress().next();
    Address end = loop.getAddress(1);
    return new Loop(body, end, body == null || end == null ? null : lastOf(loop, body, end));
  }

  private static Instruction lastOf(Instruction loop, Address body, Address end) {
    Listing listing = loop.getProgram().getListing();
    FunctionManager functions = loop.getProgram().getFunctionManager();
    Function owner = functions.getFunctionContaining(loop.getMinAddress());
    if (owner == null) return null;
    Instruction instruction = loop;
    for (Address at = body; at != null && at.compareTo(end) < 0; ) {
      instruction = nextIn(listing, instruction, at);
      if (instruction == null
          || LOOPS.contains(instruction.getMnemonicString())
          || usesLoopRegister(instruction)
          || !owner.equals(functions.getFunctionContaining(instruction.getMinAddress())))
        return null;
      at = instruction.getMaxAddress().next();
      if (end.equals(at)) return instruction;
    }
    return null;
  }

  private static Instruction nextIn(Listing listing, Instruction previous, Address at) {
    Instruction instruction = listing.getInstructionAt(at);
    if (instruction != null || previous.hasFallthrough()) return instruction;
    Instruction afterPadding = listing.getInstructionAfter(at);
    return afterPadding != null && afterPadding.getMinAddress().subtract(at) <= PADDING_BYTES
        ? afterPadding
        : null;
  }

  private static boolean usesLoopRegister(Instruction instruction) {
    for (int operand = 0; operand < instruction.getNumOperands(); operand++)
      for (Object value : instruction.getOpObjects(operand))
        if (value instanceof Register register && LOOP_REGISTERS.contains(register.getName()))
          return true;
    return false;
  }

  private static boolean jumpsToLoopStart(Instruction last) {
    Address start = last.getProgram().getRegister("LBEG").getAddress();
    boolean readsStart = false;
    for (PcodeOp operation : last.getPcode()) {
      for (Varnode input : operation.getInputs()) readsStart |= input.getAddress().equals(start);
      if (operation.getOpcode() == PcodeOp.BRANCHIND && readsStart) return true;
    }
    return false;
  }

  private boolean canRepeat(Loop loop) {
    Instruction last = loop.last();
    if (last == null
        || !loop.end().equals(last.getFallThrough())
        || last.isFallThroughOverridden()
        || last.getFlowOverride() != FlowOverride.NONE
        || !currentProgram.getEquateTable().getEquates(last.getMinAddress()).isEmpty()) return false;
    FlowType flow = last.getFlowType();
    if (flow.isJump() && flow.isConditional() && !flow.isComputed()) return true;
    return flow == RefType.FALL_THROUGH
        && Arrays.stream(last.getPcode()).noneMatch(operation -> leavesTo(operation, loop.end()));
  }

  private static boolean leavesTo(PcodeOp operation, Address end) {
    int opcode = operation.getOpcode();
    return (opcode == PcodeOp.BRANCH || opcode == PcodeOp.CBRANCH)
        && operation.getInput(0).isAddress()
        && operation.getInput(0).getAddress().equals(end);
  }

  private boolean connect(Loop loop) throws Exception {
    Instruction last = loop.last();
    Address at = last.getMinAddress();
    Address end = last.getMaxAddress();
    String decoded = last.toString();
    Reference[] kept = last.getReferencesFrom();
    if (decodeAgain(at, end, BigInteger.ONE)
        && decoded.equals(getInstructionAt(at).toString())
        && jumpsToLoopStart(getInstructionAt(at))) {
      restore(kept);
      currentProgram
          .getReferenceManager()
          .addMemoryReference(
              at, loop.body(), RefType.CONDITIONAL_COMPUTED_JUMP, SourceType.ANALYSIS, -1);
      return true;
    }
    if (!decodeAgain(at, end, BigInteger.ZERO))
      throw new IllegalStateException("The instruction at " + at + " no longer decodes");
    restore(kept);
    return false;
  }

  private boolean decodeAgain(Address at, Address end, BigInteger loopMode) throws Exception {
    currentProgram.getListing().clearCodeUnits(at, end, false);
    ProgramContext context = currentProgram.getProgramContext();
    context.setValue(register("loopMode"), at, at, loopMode);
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
