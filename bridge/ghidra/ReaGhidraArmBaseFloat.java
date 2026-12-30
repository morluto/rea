import com.google.gson.JsonParser;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSet;
import ghidra.program.model.address.AddressSetView;
import ghidra.program.model.data.DataType;
import ghidra.program.model.data.FunctionDefinition;
import ghidra.program.model.data.FunctionDefinitionDataType;
import ghidra.program.model.data.ParameterDefinition;
import ghidra.program.model.lang.CompilerSpec;
import ghidra.program.model.lang.Register;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionSignature;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.Program;
import ghidra.program.model.listing.VariableStorage;
import ghidra.program.model.pcode.Varnode;
import ghidra.program.model.symbol.FlowType;
import ghidra.program.model.symbol.SourceType;
import ghidra.util.exception.InvalidInputException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class ReaGhidraArmBaseFloat extends GhidraScript {
  static final String REPORT_KEY = "REA ARM calling convention";
  static final String POLICY = "softfp-prototype-v1";
  static final String PROTOTYPE = "__stdcall_softfp";
  private static final String VFP_PROTOTYPE = "__stdcall";

  private record Registers(AddressSet arguments, AddressSet result) {
    Registers() {
      this(new AddressSet(), new AddressSet());
    }
  }

  private record State(
      AddressSet arguments, AddressSet unread, AddressSet moved, boolean vfpValue) {
    State() {
      this(new AddressSet(), new AddressSet(), new AddressSet(), false);
    }

    State union(State other) {
      return new State(
          arguments.union(other.arguments),
          unread.union(other.unread),
          moved.union(other.moved),
          vfpValue || other.vfpValue);
    }
  }

  private static boolean usesDefaultConvention(String convention) {
    return CompilerSpec.isUnknownCallingConvention(convention) ||
        CompilerSpec.CALLING_CONVENTION_default.equals(convention);
  }

  static void applyDefault(Program program, Function function, FunctionDefinitionDataType definition)
      throws InvalidInputException {
    String report = program.getOptions(Program.PROGRAM_INFO).getString(REPORT_KEY, null);
    if (report == null ||
        !POLICY.equals(JsonParser.parseString(report).getAsJsonObject().get("policy").getAsString()))
      return;
    if (!usesDefaultConvention(definition.getCallingConventionName())) return;
    if (function != null && VFP_PROTOTYPE.equals(selectPrototype(program, function, definition)))
      return;
    definition.setCallingConvention(PROTOTYPE);
    if (!PROTOTYPE.equals(definition.getCallingConventionName()))
      throw new IllegalStateException(
          "REA softfp prototype did not apply to " + definition.getPathName());
  }

  private static Registers storage(Program program, FunctionSignature signature, String prototype) {
    List<DataType> types = new ArrayList<>(List.of(signature.getReturnType()));
    for (ParameterDefinition argument : signature.getArguments()) types.add(argument.getDataType());
    VariableStorage[] locations =
        program.getCompilerSpec().getCallingConvention(prototype).getStorageLocations(
            program, types.toArray(DataType[]::new), true, signature.hasVarArgs());
    Registers storage = new Registers();
    for (int index = 0; index < locations.length; index++)
      for (Varnode varnode : locations[index].getVarnodes())
        if (varnode.isRegister())
          (index == 0 ? storage.result() : storage.arguments())
              .add(varnode.getAddress(), varnode.getAddress().add(varnode.getSize() - 1));
    return storage;
  }

  private static AddressSet registers(Object[] operands) {
    AddressSet registers = new AddressSet();
    for (Object operand : operands)
      if (operand instanceof Register register)
        registers.add(
            register.getAddress(), register.getAddress().add(register.getMinimumByteSize() - 1));
    return registers;
  }

  private static String prototypeUsing(AddressSet observed, AddressSet vfp, AddressSet core) {
    boolean usesVfp = observed.intersects(vfp.subtract(core));
    boolean usesCore = observed.intersects(core.subtract(vfp));
    return usesVfp == usesCore ? null : usesVfp ? VFP_PROTOTYPE : PROTOTYPE;
  }

  private static String selectPrototype(
      Program program, Function function, FunctionSignature signature) {
    Registers vfp = storage(program, signature, VFP_PROTOTYPE);
    Registers core = storage(program, signature, PROTOTYPE);
    if (vfp.equals(core)) return VFP_PROTOTYPE;
    if (function.isExternal()) return PROTOTYPE;
    AddressSetView body = function.getBody();
    Address stackPointer = program.getCompilerSpec().getStackPointer().getAddress();
    Address zeroFlag = program.getRegister("ZR").getAddress();
    Registers observed = new Registers();
    Map<Address, State> states = new HashMap<>();
    states.put(
        function.getEntryPoint(),
        new State(
            vfp.arguments().union(core.arguments()),
            new AddressSet(),
            new AddressSet(),
            vfp.arguments().intersects(vfp.result())));
    Deque<Address> pending = new ArrayDeque<>(states.keySet());
    while (!pending.isEmpty()) {
      Address address = pending.remove();
      Instruction instruction = program.getListing().getInstructionAt(address);
      if (instruction == null) continue;
      State before = states.get(address);
      AddressSet reads = registers(instruction.getInputObjects());
      AddressSet writes = registers(instruction.getResultObjects());
      boolean vfpWrite = writes.intersects(vfp.result());
      AddressSet unread = before.unread().subtract(reads).subtract(writes);
      AddressSet moved =
          vfpWrite ? new AddressSet() : before.moved().subtract(reads).subtract(writes);
      String mnemonic = instruction.getMnemonicString();
      if (!writes.contains(stackPointer) || mnemonic.startsWith("ldr")) {
        observed.arguments().add(before.arguments().intersect(reads));
        unread.add(writes);
      }
      boolean move = mnemonic.startsWith("vmov");
      if (move || before.moved().intersects(reads) && !writes.contains(zeroFlag))
        moved.add(writes.intersect(core.result()));
      if (move && reads.intersects(core.result())) unread.delete(vfp.result());
      State after =
          new State(
              before.arguments().subtract(writes),
              unread,
              moved,
              before.vfpValue() || vfpWrite);
      FlowType flow = instruction.getFlowType();
      List<Address> targets = new ArrayList<>();
      if (flow.isCall()) after = new State();
      else {
        targets.addAll(Arrays.asList(instruction.getFlows()));
        if (flow.isTerminal()) {
          if (!unread.contains(core.result()))
            observed.result().add(unread.intersect(vfp.result()));
          else if (!after.vfpValue() || moved.contains(core.result()))
            observed.result().add(core.result());
        }
      }
      if (instruction.getFallThrough() != null) targets.add(instruction.getFallThrough());
      for (Address target : targets) {
        State known = states.get(target);
        State merged = known == null ? after : known.union(after);
        if (!body.contains(target) || merged.equals(known)) continue;
        states.put(target, merged);
        pending.add(target);
      }
    }
    String prototype =
        prototypeUsing(observed.arguments(), vfp.arguments(), core.arguments());
    return prototype == null
        ? prototypeUsing(observed.result(), vfp.result(), core.result())
        : prototype;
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
    Set<String> unassigned = new HashSet<>();
    for (Function function : callables) {
      if (function.isThunk()) continue;
      String convention = function.getCallingConventionName();
      if (function.getSignatureSource() == SourceType.DEFAULT ||
          !usesDefaultConvention(convention) && !VFP_PROTOTYPE.equals(convention) ||
          !PROTOTYPE.equals(
              selectPrototype(currentProgram, function, function.getSignature(true)))) {
        unassigned.add(function.getName());
        continue;
      }
      if (function.hasCustomVariableStorage()) function.setCustomVariableStorage(false);
      function.setCallingConvention(PROTOTYPE);
      if (!PROTOTYPE.equals(function.getCallingConventionName()))
        throw new IllegalStateException(
            "REA softfp prototype did not apply to " + function.getName(true));
      functions += 1;
    }
    int definitions = 0;
    Iterator<DataType> types = currentProgram.getDataTypeManager().getAllDataTypes();
    while (types.hasNext()) {
      if (!(types.next() instanceof FunctionDefinition definition) ||
          !usesDefaultConvention(definition.getCallingConventionName()) ||
          unassigned.contains(definition.getName()))
        continue;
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
