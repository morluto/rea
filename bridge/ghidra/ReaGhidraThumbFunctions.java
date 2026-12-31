import com.google.gson.JsonObject;
import ghidra.app.cmd.function.CreateFunctionCmd;
import ghidra.app.cmd.function.DecompilerSwitchAnalysisCmd;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.script.GhidraScript;
import ghidra.app.util.PseudoDisassembler;
import ghidra.framework.options.Options;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSetView;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionManager;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.Listing;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryAccessException;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceManager;
import ghidra.program.model.symbol.SourceType;
import ghidra.util.exception.CancelledException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.TreeSet;

public final class ReaGhidraThumbFunctions extends GhidraScript {
  static final String REPORT_KEY = "REA Thumb referenced functions";
  static final String POLICY = "thumb-referenced-code-v1";
  static final String CONTIGUOUS_FUNCTIONS = "contiguous-functions";
  private static final String GHIDRA_DEFAULT = "ghidra-default";
  private static final String SHARED_RETURNS = "Shared Return Calls";
  private static final String CONTIGUOUS_FUNCTIONS_OPTION =
      SHARED_RETURNS + ".Assume Contiguous Functions Only";
  private static final String SWITCHES = "Decompiler Switch Analysis";
  private static final String SWITCH_TIMEOUT_OPTION =
      SWITCHES + ".Analysis Decompiler Timeout (sec)";
  private static final int DEFAULT_SWITCH_SECONDS = 60;
  private static final int MAX_ROUNDS = 16;
  private static final int MAX_CANDIDATES = 64 * 1024;
  private static final int MAX_SWITCHES = 1024;
  private static final int WINDOW_BYTES = 1024 * 1024;
  private static final int TABLE_JUMP_BYTES = Integer.BYTES + Short.BYTES;
  private static final int DECODER_WINDOW_BYTES = 8;
  private static final int CALLED_CODE_GAP_BYTES = 64 * 1024;
  private static final int ROUND_NUMBER_MASK = 0xfff;
  private static final int PUSH_MASK = 0xff00;
  private static final int PUSH_WITH_LR = 0xb500;
  private static final int WIDE_PUSH = 0xe92d;
  private static final int WIDE_PUSH_LR = 0x4000;
  private static final int REGISTER_MASK = 0xfff0;
  private static final int LOAD_PC = 0xf850;
  private static final int LOAD_PC_INDEXED_BY_WORD = 0xf020;
  private static final long WORD_MASK = 0xffffffffL;

  private Memory memory;
  private Listing listing;
  private FunctionManager functions;
  private ReferenceManager references;
  private AddressSpace space;
  private Options analyzers;
  private PseudoDisassembler decoder;
  private TreeSet<Long> called;
  private TreeSet<Address> candidates;
  private Set<Address> switchTargets;
  private TreeSet<Address> tableJumps;
  private final Set<Address> triedJumps = new HashSet<>();
  private int candidatesLeft = MAX_CANDIDATES;
  private Set<Address> knownCases;
  private String limit;
  private int limitValue;
  private boolean decoded;

  @Override
  public void run() throws Exception {
    String processor = currentProgram.getLanguage().getProcessor().toString();
    if (!processor.equals("ARM"))
      throw new IllegalStateException(
          "Thumb functions require an ARM M-profile program, not " + processor);
    analyzers = currentProgram.getOptions(Program.ANALYSIS_PROPERTIES);
    String[] arguments = getScriptArgs();
    String step = arguments.length == 1 ? arguments[0] : "";
    switch (step) {
      case CONTIGUOUS_FUNCTIONS -> treatLongJumpsAsCalls();
      case POLICY -> addReferencedFunctions();
      default -> throw new IllegalArgumentException(
          "Thumb functions require one step: " + CONTIGUOUS_FUNCTIONS + " or " + POLICY);
    }
  }

  private void treatLongJumpsAsCalls() {
    if (!analyzers.isRegistered(CONTIGUOUS_FUNCTIONS_OPTION))
      throw new IllegalStateException(
          "Ghidra did not register the option " + CONTIGUOUS_FUNCTIONS_OPTION);
    analyzers.setBoolean(CONTIGUOUS_FUNCTIONS_OPTION, true);
  }

  private void addReferencedFunctions() throws Exception {
    memory = currentProgram.getMemory();
    listing = currentProgram.getListing();
    functions = currentProgram.getFunctionManager();
    references = currentProgram.getReferenceManager();
    space = currentProgram.getAddressFactory().getDefaultAddressSpace();
    int added = 0;
    int rounds = 0;
    boolean finished = false;
    while (!finished && limit == null) {
      if (rounds == MAX_ROUNDS) {
        stopAt("rounds", MAX_ROUNDS);
        break;
      }
      int created = addRound();
      if (created > 0 || decoded) analyzeChanges(currentProgram);
      boolean resolved = resolveSwitches();
      if (resolved) analyzeChanges(currentProgram);
      finished = created == 0 && !decoded && !resolved && limit == null;
      added += created;
      rounds += 1;
    }
    JsonObject report = new JsonObject();
    report.addProperty("policy", POLICY);
    report.addProperty("shared_returns", sharedReturns());
    report.addProperty("added", added);
    report.addProperty("switch_targets", switchTargets.size());
    if (limit != null) {
      JsonObject stop = new JsonObject();
      stop.addProperty("limit", limit);
      stop.addProperty("value", limitValue);
      report.add("stopped_at", stop);
    }
    currentProgram.getOptions(Program.PROGRAM_INFO).setString(REPORT_KEY, report.toString());
    println("REA Thumb referenced functions: " + report + " rounds=" + rounds);
  }

  private void stopAt(String name, int value) {
    if (limit != null) return;
    limit = name;
    limitValue = value;
  }

  private String sharedReturns() {
    return analyzers.getBoolean(SHARED_RETURNS, false)
        && analyzers.getBoolean(CONTIGUOUS_FUNCTIONS_OPTION, false)
        ? CONTIGUOUS_FUNCTIONS : GHIDRA_DEFAULT;
  }

  private int addRound() throws Exception {
    decoder = new PseudoDisassembler(currentProgram);
    called = calledFunctions();
    decoded = false;
    findCandidates();
    int created = 0;
    for (Address target : candidates) {
      monitor.checkCancelled();
      if (!isUnclaimed(target) || !looksLikeFunction(target)) continue;
      if (listing.getInstructionAt(target) == null) {
        disassemble(target);
        if (listing.getInstructionAt(target) == null) continue;
        decoded = true;
      }
      AddressSetView body = CreateFunctionCmd.getFunctionBody(currentProgram, target, monitor);
      if (body.isEmpty() || functions.getFunctionsOverlapping(body).hasNext()) continue;
      if (new CreateFunctionCmd(null, target, body, SourceType.ANALYSIS)
              .applyTo(currentProgram, monitor)) created += 1;
    }
    return created;
  }

  private boolean resolveSwitches() throws Exception {
    if (!analyzers.getBoolean(SWITCHES, false)) return false;
    int seconds = analyzers.getInt(SWITCH_TIMEOUT_OPTION, DEFAULT_SWITCH_SECONDS);
    boolean resolved = false;
    DecompInterface decompiler = null;
    try {
      for (Address location : tableJumps) {
        monitor.checkCancelled();
        Instruction jump = listing.getInstructionAt(location);
        Function function = functions.getFunctionContaining(location);
        if (jump == null || function == null || jump.getFlows().length > 0
            || !triedJumps.add(location)) continue;
        if (triedJumps.size() > MAX_SWITCHES) {
          stopAt("switch-tables", MAX_SWITCHES);
          break;
        }
        if (decompiler == null) decompiler = openDecompiler();
        DecompileResults results = decompiler.decompileFunction(function, seconds, monitor);
        if (results.isTimedOut()) {
          stopAt("switch-seconds", seconds);
          break;
        }
        if (results.getHighFunction() == null) continue;
        long size = function.getBody().getNumAddresses();
        new DecompilerSwitchAnalysisCmd(results).applyTo(currentProgram, monitor);
        resolved |= jump.getFlows().length > 0 || function.getBody().getNumAddresses() != size;
      }
    } finally {
      if (decompiler != null) decompiler.dispose();
    }
    return resolved;
  }

  private DecompInterface openDecompiler() {
    DecompInterface decompiler = new DecompInterface();
    if (decompiler.openProgram(currentProgram)) return decompiler;
    String reason = decompiler.getLastMessage();
    decompiler.dispose();
    throw new IllegalStateException("Decompiler refused the program: " + reason);
  }

  private TreeSet<Long> calledFunctions() throws CancelledException {
    TreeSet<Long> entries = new TreeSet<>();
    for (Function function : functions.getFunctions(true)) {
      monitor.checkCancelled();
      Address entry = function.getEntryPoint();
      if (entry.getAddressSpace().equals(space) && isCalled(entry)) entries.add(entry.getOffset());
    }
    return entries;
  }

  private boolean isCalled(Address entry) {
    if (currentProgram.getSymbolTable().isExternalEntryPoint(entry)) return true;
    for (Reference reference : references.getReferencesTo(entry))
      if (reference.getReferenceType().isCall()
          && listing.getInstructionAt(reference.getFromAddress()) != null) return true;
    return false;
  }

  private void findCandidates() throws Exception {
    candidates = new TreeSet<>();
    switchTargets = new HashSet<>();
    tableJumps = new TreeSet<>();
    for (MemoryBlock block : memory.getBlocks())
      if (block.isInitialized() && block.getStart().getAddressSpace().equals(space))
        collectPointers(block);
    for (Address pointer :
        references.getReferenceDestinationIterator(currentProgram.getMinAddress(), true)) {
      monitor.checkCancelled();
      if (pointer.getAddressSpace().equals(space) && isInstructionData(pointer))
        addCandidate(pointer.getOffset());
    }
    if (switchTargets.size() > MAX_CANDIDATES) {
      candidates.clear();
      stopAt("code-addresses", MAX_CANDIDATES);
    } else candidates.removeAll(switchTargets);
  }

  private void collectPointers(MemoryBlock block) throws Exception {
    long size = block.getSize();
    byte[] window = new byte[(int) Math.min(size, WINDOW_BYTES + TABLE_JUMP_BYTES)];
    boolean inSwitchTable = false;
    for (long at = -block.getStart().getOffset() & 3; at + Integer.BYTES <= size;
        at += WINDOW_BYTES) {
      monitor.checkCancelled();
      long start = Math.max(0, at - TABLE_JUMP_BYTES);
      int length = (int) Math.min(size - start, at - start + WINDOW_BYTES);
      if (block.getBytes(block.getStart().add(start), window, 0, length) != length)
        throw new IllegalStateException("Short read of memory block " + block.getName());
      for (int within = (int) (at - start); within + Integer.BYTES <= length;
          within += Integer.BYTES)
        inSwitchTable = visitWord(
            block.getStart().add(start + within), window, within, inSwitchTable);
    }
  }

  private boolean visitWord(Address location, byte[] window, int at, boolean inSwitchTable) {
    long value = word(window, at) & WORD_MASK;
    Address target = thumbCode(value);
    if (target == null || listing.getInstructionContaining(location) != null) return false;
    int jumpBytes = tableJumpBefore(window, at);
    if (jumpBytes > 0) addTableJump(location.subtract(jumpBytes));
    boolean inTable = jumpBytes > 0
        || inSwitchTable && (knownCases.isEmpty() || knownCases.contains(target));
    if (!inTable) {
      addCandidate(value);
      return false;
    }
    if (!isUnclaimed(target)) return true;
    if (switchTargets.size() <= MAX_CANDIDATES) switchTargets.add(target);
    return true;
  }

  private void addTableJump(Address location) {
    Instruction jump = listing.getInstructionAt(location);
    knownCases = jump == null ? Set.of() : Set.copyOf(Arrays.asList(jump.getFlows()));
    if (!knownCases.isEmpty()) return;
    if (tableJumps.size() < MAX_SWITCHES) tableJumps.add(location);
    else stopAt("switch-tables", MAX_SWITCHES);
  }

  private void addCandidate(long pointer) {
    Address target = thumbCode(pointer);
    if (target == null || (pointer & ROUND_NUMBER_MASK) == 1 || !isBetweenCalledFunctions(target)
        || !isUnclaimed(target) || candidates.contains(target)) return;
    if (candidatesLeft == 0) {
      stopAt("code-addresses", MAX_CANDIDATES);
      return;
    }
    candidatesLeft -= 1;
    candidates.add(target);
  }

  private Address thumbCode(long pointer) {
    if ((pointer & 1) == 0) return null;
    Address target = space.getAddress(pointer - 1);
    MemoryBlock block = memory.getBlock(target);
    return block != null && block.isInitialized() && block.isExecute() ? target : null;
  }

  private boolean isBetweenCalledFunctions(Address target) {
    MemoryBlock block = memory.getBlock(target);
    Long previous = called.floor(target.getOffset());
    Long next = called.higher(target.getOffset());
    return previous != null && previous >= block.getStart().getOffset()
        && next != null && next <= block.getEnd().getOffset()
        && next - previous <= CALLED_CODE_GAP_BYTES;
  }

  private static int tableJumpBefore(byte[] bytes, int table) {
    for (int back = Integer.BYTES; back <= TABLE_JUMP_BYTES && back <= table; back += Short.BYTES)
      if ((halfword(bytes, table - back) & REGISTER_MASK) == LOAD_PC
          && (halfword(bytes, table - back + Short.BYTES) & REGISTER_MASK)
              == LOAD_PC_INDEXED_BY_WORD) return back;
    return 0;
  }

  private boolean isInstructionData(Address destination) {
    for (Reference reference : references.getReferencesTo(destination))
      if (reference.getReferenceType().isData()
          && listing.getInstructionAt(reference.getFromAddress()) != null) return true;
    return false;
  }

  private boolean isUnclaimed(Address target) {
    Instruction instruction = listing.getInstructionContaining(target);
    return functions.getFunctionContaining(target) == null
        && listing.getDefinedDataContaining(target) == null
        && (instruction == null || instruction.getAddress().equals(target));
  }

  private boolean looksLikeFunction(Address target) {
    long left = memory.getBlock(target).getEnd().subtract(target) + 1;
    return left < DECODER_WINDOW_BYTES || pushesReturnAddress(target)
        || decoder.isValidSubroutine(target, true);
  }

  private boolean pushesReturnAddress(Address target) {
    try {
      int first = Short.toUnsignedInt(memory.getShort(target));
      return (first & PUSH_MASK) == PUSH_WITH_LR
          || first == WIDE_PUSH && (memory.getShort(target.add(Short.BYTES)) & WIDE_PUSH_LR) != 0;
    } catch (MemoryAccessException shortRead) {
      return false;
    }
  }

  private static int word(byte[] bytes, int at) {
    return halfword(bytes, at) | halfword(bytes, at + Short.BYTES) << Short.SIZE;
  }

  private static int halfword(byte[] bytes, int at) {
    return Byte.toUnsignedInt(bytes[at]) | Byte.toUnsignedInt(bytes[at + 1]) << Byte.SIZE;
  }
}
