import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import ghidra.app.plugin.processors.sleigh.Constructor;
import ghidra.app.plugin.processors.sleigh.SleighLanguage;
import ghidra.app.plugin.processors.sleigh.symbol.SubtableSymbol;
import ghidra.app.plugin.processors.sleigh.template.ConstTpl;
import ghidra.app.plugin.processors.sleigh.template.ConstructTpl;
import ghidra.app.plugin.processors.sleigh.template.OpTpl;
import ghidra.app.plugin.processors.sleigh.template.VarnodeTpl;
import ghidra.app.util.headless.HeadlessScript;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.lang.Language;
import ghidra.program.model.listing.Program;
import ghidra.program.model.pcode.PcodeOp;
import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.BiFunction;

public final class ReaGhidraXtensaRules extends HeadlessScript {
  static final String POLICY = "convert-v1";
  private static final String BEFORE_ANALYSIS = "REA Xtensa instruction rules before analysis";

  private record Rule(
      List<String> faulty,
      String corrected,
      BiFunction<OpTpl[], AddressSpace, OpTpl[]> correct) {}

  private static final String TARGET = "space0[offset0]:size0";
  private static final String SCALE =
      "u0:4=INT_LEFT(const[1]:4,space2[offset2]:4);u1:size1=INT2FLOAT(u0:4);"
          + "u2:size1=FLOAT_MULT(space1[offset1]:size1,u1:size1);";
  private static final String CONVERTED = TARGET + "=TRUNC(u2:size1);";

  private static final Map<String, Rule> RULES =
      new TreeMap<>(
          Map.of(
              "trunc.s",
              new Rule(List.of(saturating("TRUNC")), SCALE + CONVERTED, converting(null)),
              "round.s",
              new Rule(
                  List.of(saturating("ROUND")),
                  rounded("ROUND"),
                  converting(PcodeOp.FLOAT_ROUND)),
              "floor.s",
              new Rule(
                  List.of(SCALE + TARGET + "=FLOOR(u2:size1);"),
                  rounded("FLOOR"),
                  converting(PcodeOp.FLOAT_FLOOR)),
              "ceil.s",
              new Rule(
                  List.of(SCALE + TARGET + "=CEIL(u2:size1);"),
                  rounded("CEIL"),
                  converting(PcodeOp.FLOAT_CEIL)),
              "utrunc.s",
              new Rule(
                  List.of(unsignedInSixteenBits("u3:4"), unsignedInSixteenBits("u3+4:4")),
                  "u0:4=INT_LEFT(const[1]:4,space2[offset2]:4);u1:4=INT2FLOAT(u0:4);"
                      + "u2:size1=FLOAT_MULT(space1[offset1]:size1,u1:4);u3:8=TRUNC(u2:size1);"
                      + TARGET
                      + "=SUBPIECE(u3:8,const[0]:4);",
                  ReaGhidraXtensaRules::convertUnsigned),
              "nsa",
              new Rule(
                  List.of(
                      "u0:size0=INT_NEGATE(space0[offset0]:size0);"
                          + "space1[offset1]:size1=LZCOUNT(u0:size0);"),
                  "u0:size0=INT_SRIGHT(space0[offset0]:size0,const[1f]:4);"
                      + "u0:size0=INT_XOR(space0[offset0]:size0,u0:size0);"
                      + "u0:size0=LZCOUNT(u0:size0);"
                      + "space1[offset1]:size1=INT_SUB(u0:size0,const[1]:size0);",
                  ReaGhidraXtensaRules::countSignBits)));

  @Override
  public void run() throws Exception {
    String[] arguments = getScriptArgs();
    if (arguments.length != 1 || !POLICY.equals(arguments[0]))
      throw new IllegalArgumentException("Xtensa instruction rules require the policy " + POLICY);
    println("REA Xtensa instruction rules: " + correct(currentProgram.getLanguage()));
    currentProgram.getOptions(Program.PROGRAM_INFO).setString(BEFORE_ANALYSIS, POLICY);
  }

  static JsonObject correctForSession(Program program, boolean existingProject)
      throws ReflectiveOperationException {
    String installed =
        program.getOptions(Program.PROGRAM_INFO).getString(BEFORE_ANALYSIS, null);
    if (!existingProject && !POLICY.equals(installed))
      throw new IllegalStateException(
          "REA did not correct the Xtensa instruction rules before analysis");
    return correct(program.getLanguage());
  }

  private static JsonObject correct(Language language) throws ReflectiveOperationException {
    JsonArray corrected = new JsonArray();
    JsonArray unrecognized = new JsonArray();
    Map<String, List<Constructor>> constructors = constructors((SleighLanguage) language);
    AddressSpace constants = language.getAddressFactory().getConstantSpace();
    for (Map.Entry<String, Rule> entry : RULES.entrySet())
      (apply(entry.getValue(), constructors.get(entry.getKey()), constants)
              ? corrected
              : unrecognized)
          .add(entry.getKey());
    JsonObject report = new JsonObject();
    report.addProperty("policy", POLICY);
    report.add("corrected", corrected);
    report.add("unrecognized", unrecognized);
    return report;
  }

  static String limitation(JsonObject report, String mnemonic) {
    JsonPrimitive name = new JsonPrimitive(mnemonic);
    if (report.getAsJsonArray("corrected").contains(name))
      return "Ghidra's own rule for the Xtensa instruction "
          + mnemonic
          + " gives a wrong value. REA corrected the rule for this session, so pseudocode shows the"
          + " chip's result."
          + (mnemonic.endsWith(".s")
              ? " It does not show this: on the chip, NaN or a number that does not fit becomes the"
                  + " largest or smallest result."
              : "")
          + (mnemonic.equals("round.s")
              ? " An exact half goes to the even number on the chip, and away from zero in Ghidra's"
                  + " ROUND."
              : "");
    if (report.getAsJsonArray("unrecognized").contains(name))
      return "REA does not recognize this Ghidra's rule for the Xtensa instruction "
          + mnemonic
          + " and left it alone. Ghidra 12.2 computes a wrong value for it, so check the pseudocode"
          + " against the instruction.";
    return null;
  }

  private static Map<String, List<Constructor>> constructors(SleighLanguage language) {
    Map<String, List<Constructor>> found = new HashMap<>();
    if (language.getSymbolTable().findGlobalSymbol("instruction")
        instanceof SubtableSymbol instructions)
      for (int index = 0; index < instructions.getNumConstructors(); index++) {
        Constructor constructor = instructions.getConstructor(index);
        List<String> pieces = constructor.getPrintPieces();
        if (!pieces.isEmpty() && RULES.containsKey(pieces.get(0)))
          found.computeIfAbsent(pieces.get(0), name -> new ArrayList<>()).add(constructor);
      }
    return found;
  }

  private static boolean apply(
      Rule rule, List<Constructor> constructors, AddressSpace constants)
      throws ReflectiveOperationException {
    if (constructors == null || constructors.size() != 1) return false;
    Constructor constructor = constructors.get(0);
    ConstructTpl template = constructor.getTempl();
    if (template == null) return false;
    String known = describe(template.getOpVec());
    if (known.equals(rule.corrected())) return true;
    if (!rule.faulty().contains(known)) return false;
    OpTpl[] operations = rule.correct().apply(template.getOpVec(), constants);
    if (!describe(operations).equals(rule.corrected())) return false;
    Field field = Constructor.class.getDeclaredField("templ");
    field.setAccessible(true);
    field.set(constructor, new ConstructTpl(operations, template.getResult(), 0));
    return true;
  }

  private static String describe(OpTpl[] operations) {
    List<Temporary> temporaries = new ArrayList<>();
    StringBuilder text = new StringBuilder();
    for (OpTpl operation : operations) {
      if (operation.getOutput() != null)
        text.append(describe(operation.getOutput(), temporaries)).append('=');
      text.append(PcodeOp.getMnemonic(operation.getOpcode())).append('(');
      VarnodeTpl[] inputs = operation.getInput();
      for (int index = 0; index < inputs.length; index++)
        text.append(index == 0 ? "" : ",").append(describe(inputs[index], temporaries));
      text.append(");");
    }
    return text.toString();
  }

  private record Temporary(long offset, long size) {}

  private static String describe(VarnodeTpl varnode, List<Temporary> temporaries) {
    ConstTpl space = varnode.getSpace();
    ConstTpl offset = varnode.getOffset();
    String place =
        space.isUniqueSpace() && offset.getType() == ConstTpl.REAL
            ? temporary(offset.getReal(), varnode.getSize(), temporaries)
            : describe(space) + "[" + describe(offset) + "]";
    return place + ":" + describe(varnode.getSize());
  }

  private static String temporary(long offset, ConstTpl size, List<Temporary> temporaries) {
    for (int index = 0; index < temporaries.size(); index++) {
      Temporary known = temporaries.get(index);
      if (offset == known.offset()) return "u" + index;
      if (offset > known.offset() && offset < known.offset() + known.size())
        return "u" + index + "+" + (offset - known.offset());
    }
    temporaries.add(new Temporary(offset, size.getType() == ConstTpl.REAL ? size.getReal() : 0));
    return "u" + (temporaries.size() - 1);
  }

  private static String describe(ConstTpl value) {
    if (value.getType() == ConstTpl.SPACEID) return value.getSpaceId().getName();
    if (value.getType() != ConstTpl.HANDLE) return value.toString();
    return switch (value.getSelect()) {
      case ConstTpl.V_SPACE -> "space" + value.getHandleIndex();
      case ConstTpl.V_OFFSET -> "offset" + value.getHandleIndex();
      case ConstTpl.V_SIZE -> "size" + value.getHandleIndex();
      default -> "offset" + value.getHandleIndex() + "+" + Long.toHexString(value.getReal());
    };
  }

  private static String saturating(String operation) {
    return SCALE
        + "u3:1=FLOAT_NAN(u2:size1);CBRANCH(const[[rel:0]]:4,u3:1);"
        + "u4:size1=FLOAT_MULT(space1[offset1]:size1,u0:4);"
        + TARGET
        + "="
        + operation
        + "(u4:size1);BRANCH(const[[rel:1]]:4);PTRADD(const[0]:4);"
        + TARGET
        + "=COPY(const[80000000]:size0);u5:1=FLOAT_LESS(space1[offset1]:size1,const[0]:size1);"
        + "CBRANCH(const[[rel:1]]:4,u5:1);"
        + TARGET
        + "=COPY(const[7fffffff]:size0);PTRADD(const[1]:4);";
  }

  private static String unsignedInSixteenBits(String lowWord) {
    return "u0:2=INT_LEFT(const[1]:2,space2[offset2]:2);u1:4=INT2FLOAT(u0:2);"
        + "u2:size1=FLOAT_MULT(space1[offset1]:size1,u1:4);u3:8=TRUNC(u2:size1);"
        + "u4:1=FLOAT_NAN(space1[offset1]:size1);u5:8=INT_RIGHT(u3:8,const[10]:4);"
        + "u6:1=INT_NOTEQUAL(u5:8,const[0]:8);u7:1=BOOL_OR(u4:1,u6:1);"
        + "u8:1=INT_SLESS(u3:8,const[0]:8);u9:1=BOOL_NEGATE(u7:1);"
        + "u10:1=BOOL_NEGATE(u8:1);u11:1=BOOL_AND(u9:1,u10:1);"
        + "u12:size0=INT_ZEXT(u7:1);u13:size0=INT_MULT(u12:size0,const[ffffffff]:size0);"
        + "u14:size0=INT_ZEXT(u8:1);u15:size0=INT_MULT(u14:size0,const[80000000]:size0);"
        + "u16:size0=INT_ADD(u13:size0,u15:size0);u17:4=INT_ZEXT(u11:1);"
        + "u18:4=INT_MULT(u17:4,"
        + lowWord
        + ");"
        + TARGET
        + "=INT_ADD(u16:size0,u18:4);";
  }

  private static String rounded(String operation) {
    return SCALE + "u2:size1=" + operation + "(u2:size1);" + CONVERTED;
  }

  private static BiFunction<OpTpl[], AddressSpace, OpTpl[]> converting(Integer rounding) {
    return (operations, constants) -> {
      List<OpTpl> result = new ArrayList<>(List.of(operations).subList(0, 3));
      VarnodeTpl scaled = operations[2].getOutput();
      if (rounding != null) result.add(operation(rounding, scaled, scaled));
      result.add(operation(PcodeOp.FLOAT_TRUNC, target(operations), scaled));
      return result.toArray(OpTpl[]::new);
    };
  }

  private static OpTpl[] convertUnsigned(OpTpl[] operations, AddressSpace constants) {
    VarnodeTpl scale = resized(operations[0].getOutput(), 4);
    VarnodeTpl wide = operations[3].getOutput();
    return new OpTpl[] {
      operation(
          PcodeOp.INT_LEFT,
          scale,
          constant(constants, 1, 4),
          resized(operations[0].getInput()[1], 4)),
      operation(PcodeOp.FLOAT_INT2FLOAT, operations[1].getOutput(), scale),
      operations[2],
      operations[3],
      operation(PcodeOp.SUBPIECE, target(operations), wide, constant(constants, 0, 4))
    };
  }

  private static VarnodeTpl resized(VarnodeTpl varnode, int size) {
    return new VarnodeTpl(
        varnode.getSpace(), varnode.getOffset(), new ConstTpl(ConstTpl.REAL, size));
  }

  private static VarnodeTpl constant(AddressSpace constants, long value, int size) {
    return new VarnodeTpl(
        new ConstTpl(constants), new ConstTpl(ConstTpl.REAL, value), new ConstTpl(ConstTpl.REAL, size));
  }

  private static OpTpl[] countSignBits(OpTpl[] operations, AddressSpace constants) {
    VarnodeTpl value = operations[0].getInput()[0];
    VarnodeTpl count = operations[0].getOutput();
    VarnodeTpl signShift = constant(constants, 31, 4);
    VarnodeTpl one =
        new VarnodeTpl(
            new ConstTpl(constants), new ConstTpl(ConstTpl.REAL, 1), count.getSize());
    return new OpTpl[] {
      operation(PcodeOp.INT_SRIGHT, count, value, signShift),
      operation(PcodeOp.INT_XOR, count, value, count),
      operation(PcodeOp.LZCOUNT, count, count),
      operation(PcodeOp.INT_SUB, target(operations), count, one)
    };
  }

  private static OpTpl operation(int opcode, VarnodeTpl output, VarnodeTpl... inputs) {
    return new OpTpl(opcode, output, inputs);
  }

  private static VarnodeTpl target(OpTpl[] operations) {
    return Arrays.stream(operations)
        .map(OpTpl::getOutput)
        .filter(output -> output != null && !output.getSpace().isUniqueSpace())
        .findFirst()
        .orElseThrow();
  }
}
