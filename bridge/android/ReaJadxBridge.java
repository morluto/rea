import com.atxx.jhmcp.*;
import com.google.gson.*;
import com.android.tools.smali.dexlib2.Opcodes;
import com.android.tools.smali.dexlib2.dexbacked.DexBackedDexFile;
import com.android.tools.smali.dexlib2.dexbacked.DexBackedClassDef;
import com.android.tools.smali.dexlib2.dexbacked.DexBackedMethod;
import com.android.tools.smali.dexlib2.dexbacked.instruction.DexBackedInstruction;
import com.android.tools.smali.dexlib2.dexbacked.raw.ClassDefItem;
import com.android.tools.smali.dexlib2.iface.MethodImplementation;
import com.android.tools.smali.dexlib2.iface.instruction.*;
import com.android.tools.smali.dexlib2.iface.reference.MethodReference;
import com.android.tools.smali.dexlib2.iface.reference.StringReference;
import com.android.tools.smali.dexlib2.iface.reference.TypeReference;
import io.modelcontextprotocol.kotlin.sdk.server.*;
import io.modelcontextprotocol.kotlin.sdk.types.*;
import jadx.api.*;
import jadx.api.plugins.input.data.annotations.EncodedValue;
import jadx.api.plugins.input.data.attributes.JadxAttrType;
import jadx.api.plugins.input.data.ICodeReader;
import jadx.api.plugins.input.data.IMethodRef;
import jadx.api.plugins.input.insns.InsnIndexType;
import jadx.api.plugins.input.insns.Opcode;
import jadx.core.codegen.TypeGen;
import jadx.core.dex.info.MethodInfo;
import jadx.core.dex.instructions.args.ArgType;
import jadx.core.dex.nodes.*;
import jadx.core.xmlgen.BinaryXMLParser;
import java.io.FilterInputStream;
import java.io.InterruptedIOException;
import java.io.PrintStream;
import java.io.StringReader;
import java.io.InputStream;
import java.io.IOException;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import kotlin.Unit;
import kotlin.ResultKt;
import kotlin.coroutines.Continuation;
import kotlin.coroutines.CoroutineContext;
import kotlin.coroutines.EmptyCoroutineContext;
import kotlin.coroutines.intrinsics.IntrinsicsKt;
import kotlinx.coroutines.BuildersKt;
import kotlinx.io.CoreKt;
import kotlinx.io.JvmCoreKt;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.InputSource;

class ReaJadxBridge {
  static final String BRIDGE_NAME = "rea-jadx-bridge";
  static final String BRIDGE_VERSION = "14";
  private static final int DEFAULT_MAX_EXTERNAL_CALLER_INDEX_ENTRIES = 4096;
  private static final Gson JSON = new Gson();
  private final SessionHolder holder;
  private int maxExternalCallerIndexEntries = DEFAULT_MAX_EXTERNAL_CALLER_INDEX_ENTRIES;
  private JadxSession indexedSession;
  private Map<String, List<ClassSnapshot>> classes = Map.of();
  private List<ClassSnapshot> orderedClasses = List.of();
  private JadxSession manifestSession;
  private ManifestSnapshot manifestSnapshot;
  private ExternalInventory externalInventory;

  private record MethodSnapshot(MethodNode methodNode, String name, String rawName, String shortId,
      int overloadIndex, List<String> bodyAbsenceMarkers, Map<String, Object> summary) {}
  private record ClassSnapshot(JavaClass node, List<MethodSnapshot> methods, Map<String, Object> summary,
      Map<String, Object> summaryWithValues) {}
  private record ManifestSnapshot(String text, Map<String, Object> summary) {}
  private record ExternalMethod(MethodInfo info, Map<String, Object> summary) {}
  private record ExternalCallerTarget(ClassSnapshot owner, MethodSnapshot method) {}
  private record ExternalInventory(JadxSession session, String className, String methodName,
      List<ExternalMethod> methods, Map<String, List<ExternalCallerTarget>> callersByShortId) {}

  private static final class InputFailure extends IllegalArgumentException {
    final String field;
    InputFailure(String field, String message) { super(message); this.field = field; }
  }
  private static final class ReferenceLimit extends IllegalArgumentException {
    final String stage;
    ReferenceLimit(String stage) { super("External reference representation limit"); this.stage = stage; }
  }

  private ReaJadxBridge(SessionHolder holder) { this.holder = holder; }

  private static CallToolResult text(String value, boolean failed) {
    return new CallToolResult(List.of(new TextContent(value, null, null)), failed, null, null);
  }

  private static CallToolResult json(Object value) { return text(JSON.toJson(value), false); }

  static Object loadResult(Object result) {
    try { ResultKt.throwOnFailure(result); }
    catch (Throwable failure) {
      if (failure instanceof java.util.concurrent.CancellationException
          || failure instanceof Error && !(failure instanceof OutOfMemoryError)) return result;
      if (failure instanceof OutOfMemoryError) {
        String reason = failure.getMessage();
        boolean heap = "Java heap space".equals(reason) || "GC overhead limit exceeded".equals(reason);
        Map<String, Object> reply = new LinkedHashMap<>();
        reply.put("kind", "jvm-memory-failure");
        reply.put("memory_area", heap ? "heap" : "unknown");
        reply.put("exception_type", "java.lang.OutOfMemoryError");
        if (reason != null) reply.put("message", reason);
        reply.put("max_heap_bytes", Runtime.getRuntime().maxMemory());
        return text(JSON.toJson(reply), true);
      }
      return text("load failed: " + failure.getMessage(), true);
    }
    SessionHolder.LoadResult loaded = (SessionHolder.LoadResult) result;
    Map<String, Object> reply = new LinkedHashMap<>();
    reply.put("state", "LOADED");
    reply.put("apk_path", loaded.getApkPath());
    reply.put("class_count", loaded.getClassCount());
    reply.put("raw_class_count", loaded.getRawClassCount());
    reply.put("resource_count", loaded.getResourceCount());
    reply.put("load_duration_ms", loaded.getLoadDurationMs());
    reply.put("decompile_timeout_ms", loaded.getDecompileTimeoutMs());
    reply.put("threads", loaded.getThreads());
    reply.put("code_cache_size", loaded.getCodeCacheSize());
    reply.put("resources", loaded.getResourceMode());
    if (!loaded.getIncludePackages().isEmpty()) reply.put("include_packages", loaded.getIncludePackages());
    if (!loaded.getExcludePackages().isEmpty()) reply.put("exclude_packages", loaded.getExcludePackages());
    return json(reply);
  }

  private Object load(kotlinx.serialization.json.JsonObject arguments, SessionConfig defaults,
      Continuation<? super CallToolResult> continuation) {
    JsonObject args = JsonParser.parseString(arguments.toString()).getAsJsonObject();
    String path = string(args, "path");
    SessionConfig options = defaults.withLoadOverrides(
        optionalString(args, "include_packages"), optionalString(args, "exclude_packages"),
        args.has("threads") ? integer(args, "threads", 1) : null,
        args.has("code_cache_size") ? integer(args, "code_cache_size", 64) : null,
        optionalString(args, "resources"));
    clearManifest();
    return loadCall(next -> holder.load(path, options, next), continuation);
  }

  static Object loadCall(kotlin.jvm.functions.Function1<Continuation<SessionHolder.LoadResult>, Object> load,
      Continuation<? super CallToolResult> continuation) {
    var forwarded = new java.util.concurrent.atomic.AtomicBoolean();
    Continuation<SessionHolder.LoadResult> resumed = new Continuation<>() {
      public CoroutineContext getContext() { return continuation.getContext(); }
      public void resumeWith(Object result) {
        if (!forwarded.compareAndSet(false, true)) throw new IllegalStateException("Load resumed twice");
        Object translated;
        try { translated = loadResult(result); }
        catch (Throwable failure) { translated = ResultKt.createFailure(failure); }
        continuation.resumeWith(translated);
      }
    };
    Object result;
    try { result = load.invoke(resumed); }
    catch (Throwable failure) {
      if (forwarded.get()) ResultKt.throwOnFailure(ResultKt.createFailure(failure));
      result = ResultKt.createFailure(failure);
    }
    if (result == IntrinsicsKt.getCOROUTINE_SUSPENDED()) return result;
    Object translated = loadResult(result);
    ResultKt.throwOnFailure(translated);
    return translated;
  }

  private static String optionalString(JsonObject args, String name) {
    return args.has(name) ? string(args, name) : null;
  }

  private static String string(JsonObject args, String name) {
    JsonElement value = args.get(name);
    if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString())
      throw new IllegalArgumentException(name + " must be a string");
    return value.getAsString();
  }

  private static boolean flag(JsonObject args, String name) {
    JsonElement value = args.get(name);
    if (value == null) return false;
    if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isBoolean())
      throw new IllegalArgumentException(name + " must be a boolean");
    return value.getAsBoolean();
  }

  private static int integer(JsonObject args, String name, int fallback) {
    JsonElement value = args.get(name);
    if (value == null) return fallback;
    if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber())
      throw new IllegalArgumentException(name + " must be a nonnegative integer");
    try {
      int result = value.getAsBigDecimal().intValueExact();
      if (result < 0) throw new ArithmeticException();
      return result;
    } catch (ArithmeticException error) {
      throw new IllegalArgumentException(name + " must be a nonnegative integer", error);
    }
  }

  private JadxSession session() {
    JadxSession current = holder.current();
    if (current == null) throw new IllegalArgumentException("No APK loaded");
    return current;
  }

  private void clearManifest() {
    indexedSession = null;
    classes = Map.of();
    orderedClasses = List.of();
    manifestSession = null;
    manifestSnapshot = null;
    externalInventory = null;
  }

  private static final int NATIVE_DEX_BYTES = 64 * 1024 * 1024;
  private static final int NATIVE_MANIFEST_BYTES = 8 * 1024 * 1024;
  private static final int NATIVE_SPLIT_TYPES = 64;
  private static final int NATIVE_SPLIT_TYPE_CHARS = 256;
  private static final long NATIVE_TOTAL_DEX_BYTES = 256L * 1024 * 1024;
  private static final long NATIVE_JSON_BYTES = 4L * 1024 * 1024;
  private static final long JNA_INDEX_BYTES = 32L * 1024 * 1024;

  private static final class NativeDex extends DexBackedDexFile {
    private OptionalIndexedSection<String> boundedStrings;
    NativeDex(byte[] bytes) { super(Opcodes.getDefault(), bytes); }

    @Override public OptionalIndexedSection<String> getStringSection() {
      if (boundedStrings == null) {
        var source = super.getStringSection();
        boundedStrings = new OptionalIndexedSection<>() {
          @Override public int size() { return source.size(); }
          @Override public int getOffset(int index) { return source.getOffset(index); }
          @Override public String getOptional(int index) { return index == -1 ? null : get(index); }
          @Override public String get(int index) {
            int offset = getBuffer().readSmallUint(source.getOffset(index));
            int units = getDataBuffer().readerAt(offset).readSmallUleb128();
            if (units > NATIVE_JSON_BYTES / 6
                || units > getDataBuffer().getBuf().length - offset)
              throw new IllegalArgumentException("DEX string exceeds the native decoding allowance");
            return source.get(index);
          }
        };
      }
      return boundedStrings;
    }
  }

  private static void checkNativeInterrupted() {
    if (Thread.currentThread().isInterrupted())
      throw new java.util.concurrent.CancellationException("Native declaration inventory interrupted");
  }

  private static final String JNA = "Lcom/sun/jna/";
  private static final Set<String> JNA_BINDERS = Set.of("register", "load", "loadLibrary");
  private static final Set<String> JNA_INTERFACES =
      Set.of(JNA + "Library;", JNA + "win32/StdCallLibrary;");
  private static final int JNA_TRACE_STEPS = 1 << 20;
  private static final int JNA_HELPER_DEPTH = 2;

  private static final class DexOpcode {
    static final com.android.tools.smali.dexlib2.Opcode
        CHECK_CAST = com.android.tools.smali.dexlib2.Opcode.CHECK_CAST,
        CONST_CLASS = com.android.tools.smali.dexlib2.Opcode.CONST_CLASS,
        INVOKE_STATIC = com.android.tools.smali.dexlib2.Opcode.INVOKE_STATIC,
        INVOKE_STATIC_RANGE = com.android.tools.smali.dexlib2.Opcode.INVOKE_STATIC_RANGE,
        FILL_ARRAY_DATA = com.android.tools.smali.dexlib2.Opcode.FILL_ARRAY_DATA,
        MOVE_RESULT_OBJECT = com.android.tools.smali.dexlib2.Opcode.MOVE_RESULT_OBJECT,
        RETURN_OBJECT = com.android.tools.smali.dexlib2.Opcode.RETURN_OBJECT;
  }

  private static String dexClassName(String type) {
    return type.startsWith("L") && type.endsWith(";")
        ? type.substring(1, type.length() - 1).replace('/', '.') : type;
  }

  private static String dexDescriptor(MethodReference method) {
    StringBuilder text = new StringBuilder("(");
    for (CharSequence parameter : method.getParameterTypes()) text.append(parameter);
    return text.append(')').append(method.getReturnType()).toString();
  }

  private record JnaCode(List<Instruction> instructions, int[] offsets,
      List<List<Integer>> before, List<List<Integer>> throwing) {
    static JnaCode of(MethodImplementation body) {
      List<Instruction> instructions = new ArrayList<>();
      Map<Integer, Integer> indexes = new HashMap<>();
      int offset = 0;
      for (Instruction instruction : body.getInstructions()) {
        indexes.put(offset, instructions.size());
        instructions.add(instruction);
        offset += instruction.getCodeUnits();
      }
      int[] offsets = new int[instructions.size()];
      indexes.forEach((at, index) -> offsets[index] = at);
      List<List<Integer>> before = new ArrayList<>();
      List<List<Integer>> throwing = new ArrayList<>();
      for (int i = 0; i < offsets.length; i++) {
        before.add(new ArrayList<>());
        throwing.add(new ArrayList<>());
      }
      for (int i = 0; i < offsets.length; i++) {
        Instruction instruction = instructions.get(i);
        var opcode = instruction.getOpcode();
        if (opcode.canContinue() && i + 1 < offsets.length) before.get(i + 1).add(i);
        if (!(instruction instanceof OffsetInstruction jump)
            || opcode == DexOpcode.FILL_ARRAY_DATA) continue;
        Integer target = indexes.get(offsets[i] + jump.getCodeOffset());
        if (target == null) throw new IllegalArgumentException("DEX branch has no target instruction");
        if (!(instructions.get(target) instanceof SwitchPayload payload)) {
          before.get(target).add(i);
          continue;
        }
        for (SwitchElement element : payload.getSwitchElements()) {
          Integer selected = indexes.get(offsets[i] + element.getOffset());
          if (selected == null) throw new IllegalArgumentException("DEX switch has no target instruction");
          before.get(selected).add(i);
        }
      }
      for (var block : body.getTryBlocks())
        for (var handler : block.getExceptionHandlers()) {
          Integer target = indexes.get(handler.getHandlerCodeAddress());
          if (target == null) throw new IllegalArgumentException("DEX handler has no target instruction");
          for (int i = 0; i < offsets.length; i++)
            if (offsets[i] >= block.getStartCodeAddress()
                && offsets[i] < block.getStartCodeAddress() + block.getCodeUnitCount()
                && instructions.get(i).getOpcode().canThrow()) throwing.get(target).add(i);
        }
      return new JnaCode(instructions, offsets, before, throwing);
    }
  }

  private static final class JnaTrace {
    final TreeSet<String> values = new TreeSet<>();
    final TreeSet<String> unknowns = new TreeSet<>();
    boolean customOptions;
  }

  private static final class JnaScan {
    private final DexBackedDexFile dex;
    private final NativeInventory inventory;
    private final String path;
    private final Set<Integer> binders = new HashSet<>();
    private final Map<String, Map<String, DexBackedMethod>> helpers = new HashMap<>();

    JnaScan(DexBackedDexFile dex, NativeInventory inventory, String path) {
      this.dex = dex;
      this.inventory = inventory;
      this.path = path;
      var methods = dex.getMethodSection();
      for (int index = 0; index < methods.size(); index++) {
        MethodReference method = methods.get(index);
        if (method.getDefiningClass().equals(JNA + "Native;") && JNA_BINDERS.contains(method.getName()))
          binders.add(index);
      }
    }

    boolean scan(DexBackedMethod method) {
      if (binders.isEmpty() || method.getDefiningClass().startsWith(JNA)) return true;
      MethodImplementation body = method.getImplementation();
      if (body == null) return true;
      JnaCode code = null;
      int index = 0;
      for (Instruction instruction : body.getInstructions()) {
        if (instruction instanceof DexBackedInstruction encoded
            && isStaticInvoke(instruction)
            && binders.contains(dex.getDataBuffer().readUshort(encoded.instructionStart + 2))) {
          if (code == null) code = JnaCode.of(body);
          if (!record(method, code, index,
              (MethodReference) ((ReferenceInstruction) instruction).getReference())) return false;
        }
        index++;
      }
      return true;
    }

    private static boolean isStaticInvoke(Instruction instruction) {
      var opcode = instruction.getOpcode();
      return opcode == DexOpcode.INVOKE_STATIC || opcode == DexOpcode.INVOKE_STATIC_RANGE;
    }

    private static int argument(Instruction invoke, int slot) {
      if (invoke instanceof RegisterRangeInstruction range) return range.getStartRegister() + slot;
      FiveRegisterInstruction registers = (FiveRegisterInstruction) invoke;
      return switch (slot) {
        case 0 -> registers.getRegisterC();
        case 1 -> registers.getRegisterD();
        case 2 -> registers.getRegisterE();
        case 3 -> registers.getRegisterF();
        default -> registers.getRegisterG();
      };
    }

    private boolean record(DexBackedMethod caller, JnaCode code, int index, MethodReference target) {
      Instruction invoke = code.instructions().get(index);
      boolean direct = target.getName().equals("register");
      boolean options = false;
      JnaTrace names = new JnaTrace();
      JnaTrace classes = new JnaTrace();
      boolean named = false;
      boolean selected = false;
      int slot = 0;
      for (CharSequence parameter : target.getParameterTypes()) {
        String type = parameter.toString();
        if (type.equals("Ljava/lang/String;") || type.equals(JNA + "NativeLibrary;")) {
          named = true;
          trace(code, index, argument(invoke, slot), names, 0);
        } else if (type.equals("Ljava/lang/Class;")) {
          selected = true;
          trace(code, index, argument(invoke, slot), classes, 0);
        } else if (type.equals("Ljava/util/Map;")) options = true;
        slot++;
      }
      options |= names.customOptions;
      if (!named) names.unknowns.add("The call names no library, so JNA searches the running process");
      if (!selected) classes.values.add(caller.getDefiningClass());
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("class_names", classes.values.stream().map(ReaJadxBridge::dexClassName).toList());
      row.put("other_class_sources", List.copyOf(classes.unknowns));
      row.put("mapping", direct ? "direct" : "interface");
      row.put("call_site", Map.of("class_name", dexClassName(caller.getDefiningClass()),
          "method_name", caller.getName(), "descriptor", dexDescriptor(caller),
          "dex_entry", path, "code_unit_offset", code.offsets()[index]));
      row.put("library_names", List.copyOf(names.values));
      row.put("other_name_sources", List.copyOf(names.unknowns));
      row.put("custom_options", options);
      return inventory.retainJna(row);
    }

    private void trace(JnaCode code, int start, int register, JnaTrace result, int depth) {
      record Position(int index, int register) {}
      Set<Position> seen = new HashSet<>();
      ArrayDeque<Position> pending = new ArrayDeque<>(List.of(new Position(start, register)));
      while (!pending.isEmpty()) {
        Position position = pending.remove();
        if (!seen.add(position)) continue;
        if (++inventory.jnaSteps > JNA_TRACE_STEPS) {
          result.unknowns.add("The register trace reached its step allowance");
          return;
        }
        if (position.index() == 0) result.unknowns.add("A parameter of the method");
        for (int thrower : code.throwing().get(position.index()))
          pending.add(new Position(thrower, position.register()));
        for (int previous : code.before().get(position.index())) {
          Instruction instruction = code.instructions().get(previous);
          var opcode = instruction.getOpcode();
          boolean writes = opcode.setsRegister() && instruction instanceof OneRegisterInstruction one
              && (one.getRegisterA() == position.register()
                  || opcode.setsWideRegister() && one.getRegisterA() + 1 == position.register());
          if (!writes || opcode == DexOpcode.CHECK_CAST)
            pending.add(new Position(previous, position.register()));
          else if (opcode.name.startsWith("move-object"))
            pending.add(new Position(previous, ((TwoRegisterInstruction) instruction).getRegisterB()));
          else source(code, previous, result, depth);
        }
      }
    }

    private void source(JnaCode code, int index, JnaTrace result, int depth) {
      Instruction instruction = code.instructions().get(index);
      if (instruction.getOpcode() == DexOpcode.MOVE_RESULT_OBJECT) {
        for (int invoke : code.before().get(index)) returned(code, invoke, result, depth);
        return;
      }
      if (instruction instanceof ReferenceInstruction reference) {
        if (reference.getReference() instanceof StringReference text) {
          result.values.add(text.getString());
          return;
        }
        if (instruction.getOpcode() == DexOpcode.CONST_CLASS
            && reference.getReference() instanceof TypeReference type) {
          result.values.add(type.getType());
          return;
        }
        result.unknowns.add(bounded("The value of " + reference.getReference()));
        return;
      }
      result.unknowns.add("A value set by " + instruction.getOpcode().name);
    }

    private void returned(JnaCode code, int index, JnaTrace result, int depth) {
      if (!(code.instructions().get(index) instanceof ReferenceInstruction reference)
          || !(reference.getReference() instanceof MethodReference target)) {
        result.unknowns.add("A value set by " + code.instructions().get(index).getOpcode().name);
        return;
      }
      if (target.getDefiningClass().equals(JNA + "NativeLibrary;") && target.getName().equals("getInstance")
          && !target.getParameterTypes().isEmpty()
          && target.getParameterTypes().get(0).toString().equals("Ljava/lang/String;")) {
        for (CharSequence parameter : target.getParameterTypes())
          if (parameter.toString().equals("Ljava/util/Map;")) result.customOptions = true;
        trace(code, index, argument(code.instructions().get(index), 0), result, depth);
        return;
      }
      DexBackedMethod helper = depth < JNA_HELPER_DEPTH
          && isStaticInvoke(code.instructions().get(index))
          ? helper(target) : null;
      MethodImplementation body = helper == null ? null : helper.getImplementation();
      if (body == null) {
        result.unknowns.add(bounded("The result of " + target));
        return;
      }
      JnaCode callee = JnaCode.of(body);
      for (int i = 0; i < callee.instructions().size(); i++)
        if (callee.instructions().get(i).getOpcode() == DexOpcode.RETURN_OBJECT)
          trace(callee, i, ((OneRegisterInstruction) callee.instructions().get(i)).getRegisterA(),
              result, depth + 1);
    }

    private DexBackedMethod helper(MethodReference target) {
      return helpers.computeIfAbsent(target.getDefiningClass(), type -> {
        Map<String, DexBackedMethod> methods = new HashMap<>();
        for (DexBackedClassDef cls : dex.getClasses())
          if (cls.getType().equals(type))
            for (DexBackedMethod method : cls.getDirectMethods(false)) methods.put(method.toString(), method);
        return methods;
      }).get(target.toString());
    }

    private static String bounded(String text) {
      return text.length() > 512 ? text.substring(0, 512) : text;
    }
  }

  private record NativeOrigin(String path, int entryIndex, int classIndex, String className) {}

  private record NativeMethod(NativeOrigin origin, int index, int order, String name,
      String descriptor, long bytes) {
    static NativeMethod read(NativeOrigin origin, DexBackedMethod method, int order) {
      String name = method.getName();
      String returnType = method.getReturnType();
      long characters = 2L + returnType.length();
      List<? extends CharSequence> parameters = method.getParameterTypes();
      for (CharSequence parameter : parameters) {
        characters += parameter.length();
        if (characters * 6L > NATIVE_JSON_BYTES) return null;
      }
      long bytes = 512L + 6L * (origin.className().length() + name.length()
          + origin.path().length() + characters);
      if (bytes > NATIVE_JSON_BYTES) return null;
      StringBuilder descriptor = new StringBuilder((int) characters).append('(');
      for (CharSequence parameter : parameters) descriptor.append(parameter);
      descriptor.append(')').append(returnType);
      return new NativeMethod(origin, method.getMethodIndex(), order, name, descriptor.toString(), bytes);
    }
  }

  private record NativeDeclaration(NativeMethod method, boolean jnaInterface) {
    Map<String, Object> row(int sourceIndex) {
      NativeOrigin origin = method.origin();
      Map<String, Object> row = new LinkedHashMap<>(Map.of("source_index", sourceIndex,
          "class_name", origin.className(), "method_name", method.name(),
          "descriptor", method.descriptor(), "dex_entry", origin.path(),
          "dex_entry_index", origin.entryIndex(), "class_index", origin.classIndex(),
          "method_index", method.index()));
      if (jnaInterface) row.put("declared_as", "jna-interface");
      return row;
    }
  }

  private static final class NativeInventory {
    final List<NativeDeclaration> methods = new ArrayList<>();
    final List<Map<String, Object>> jnaRegistrations = new ArrayList<>();
    int jnaSteps;
    final List<String> unknowns = new ArrayList<>();
    long retainedBytes = 1024;
    int dexEntries;
    int examinedDexEntries;
    int examinedClasses;
    int examinedMethods;
    boolean partial;
    boolean diagnosticLimit;
    Map<String, Object> manifestSplits =
        Map.of("status", "unknown", "reason", "Root AndroidManifest.xml was not examined");

    void unknown(String reason) {
      partial = true;
      long bytes = 64L + reason.length() * 6L;
      if (unknowns.size() < 16 && retainedBytes + bytes <= NATIVE_JSON_BYTES - 4096) {
        unknowns.add(reason);
        retainedBytes += bytes;
      } else if (!diagnosticLimit) {
        diagnosticLimit = true;
        unknowns.add("Additional native-inventory limitations exceed the retained diagnostic allowance.");
      }
    }

    boolean retain(NativeMethod method, boolean jnaInterface) {
      if (method == null || retainedBytes + method.bytes() > NATIVE_JSON_BYTES - 4096) {
        unknown("Native declarations exceed the 4 MiB retained JSON allowance; remaining declarations are unknown.");
        return false;
      }
      retainedBytes += method.bytes();
      methods.add(new NativeDeclaration(method, jnaInterface));
      return true;
    }

    boolean retainJna(Map<String, Object> registration) {
      long bytes = 512L + 6L * registration.toString().length();
      if (retainedBytes + bytes > NATIVE_JSON_BYTES - 4096) {
        unknown("JNA registrations exceed the 4 MiB retained JSON allowance; remaining registrations are unknown.");
        return false;
      }
      retainedBytes += bytes;
      jnaRegistrations.add(registration);
      return true;
    }

    Map<String, Object> result(JnaAncestry ancestry) {
      ancestry.retainMethods(this);
      methods.sort(Comparator.comparingInt(row -> row.method().order()));
      List<Map<String, Object>> rows = new ArrayList<>(methods.size());
      for (NativeDeclaration method : methods) rows.add(method.row(rows.size()));
      return Map.of("scope", "apk-root-dex-declarations", "methods", List.copyOf(rows),
          "jna_registrations", List.copyOf(jnaRegistrations),
          "coverage", Map.of("status", partial ? "partial" : "complete",
              "dex_entries", dexEntries, "examined_dex_entries", examinedDexEntries,
              "examined_classes", examinedClasses, "examined_methods", examinedMethods),
          "unknowns", List.copyOf(unknowns), "manifest_splits", manifestSplits);
    }
  }

  private enum JnaAncestryStatus { UNRELATED, BINDING, UNRESOLVED }

  private static final class JnaType {
    int definitions;
    final List<JnaParents> referringLists = new ArrayList<>();
  }

  private static final class JnaParents {
    final List<JnaType> definingTypes = new ArrayList<>();
    JnaAncestryStatus status = JnaAncestryStatus.UNRELATED;
  }

  private record JnaCandidate(JnaParents parents, NativeMethod method) {}

  private static final class JnaAncestry {
    final Map<String, JnaType> types = new HashMap<>();
    final List<JnaCandidate> candidates = new ArrayList<>();
    long availableBytes = JNA_INDEX_BYTES;
    boolean exhausted;

    private boolean reserve(long bytes) {
      if (exhausted) return false;
      if (bytes > availableBytes) {
        exhausted = true;
        return false;
      }
      availableBytes -= bytes;
      return true;
    }

    private JnaType type(String descriptor) {
      JnaType known = types.get(descriptor);
      if (known != null) return known;
      if (!reserve(192L + 2L * descriptor.length())) return null;
      JnaType created = new JnaType();
      types.put(descriptor, created);
      return created;
    }

    JnaParents define(String descriptor, DexBackedClassDef cls, int classOffset,
        Map<Integer, JnaParents> lists) {
      if (exhausted) return null;
      JnaType definingType = type(descriptor);
      if (definingType == null) return null;
      definingType.definitions++;
      if ((cls.getAccessFlags() & 0x200) == 0) return null;
      int interfaceOffset = cls.dexFile.getBuffer().readSmallUint(classOffset + ClassDefItem.INTERFACES_OFFSET);
      if (interfaceOffset == 0) return null;
      JnaParents parents = lists.get(interfaceOffset);
      if (parents == null) {
        if (!reserve(192)) return null;
        parents = new JnaParents();
        for (String parent : cls.getInterfaces()) {
          checkNativeInterrupted();
          JnaType referenced = type(parent);
          if (referenced == null || !reserve(24)) return null;
          referenced.referringLists.add(parents);
        }
        lists.put(interfaceOffset, parents);
      }
      if (!reserve(24)) return null;
      parents.definingTypes.add(definingType);
      return parents;
    }

    void stage(JnaParents parents, NativeMethod method) {
      if (reserve(method == null ? 96 : method.bytes())) candidates.add(new JnaCandidate(parents, method));
    }

    private static void enqueue(ArrayDeque<JnaParents> pending, JnaType type, JnaAncestryStatus status) {
      for (JnaParents parents : type.referringLists) {
        checkNativeInterrupted();
        if (parents.status == JnaAncestryStatus.UNRELATED) {
          parents.status = status;
          pending.add(parents);
        }
      }
    }

    private static void propagate(
        ArrayDeque<JnaParents> pending, JnaAncestryStatus status, boolean definitionsComplete) {
      if (!definitionsComplete) return;
      while (!pending.isEmpty()) {
        checkNativeInterrupted();
        for (JnaType type : pending.remove().definingTypes) {
          if (type.definitions == 1) enqueue(pending, type, status);
        }
      }
    }

    void retainMethods(NativeInventory inventory) {
      if (exhausted)
        inventory.unknown("JNA interface ancestry exceeds the 32 MiB index allowance.");
      boolean definitionsComplete = !exhausted && inventory.examinedDexEntries == inventory.dexEntries;
      ArrayDeque<JnaParents> pending = new ArrayDeque<>();
      for (String anchor : JNA_INTERFACES) {
        JnaType type = types.get(anchor);
        if (type != null) enqueue(pending, type, JnaAncestryStatus.BINDING);
      }
      propagate(pending, JnaAncestryStatus.BINDING, definitionsComplete);
      pending.clear();
      for (var entry : types.entrySet()) {
        checkNativeInterrupted();
        if ((!definitionsComplete || entry.getValue().definitions != 1) && !JNA_INTERFACES.contains(entry.getKey()))
          enqueue(pending, entry.getValue(), JnaAncestryStatus.UNRESOLVED);
      }
      propagate(pending, JnaAncestryStatus.UNRESOLVED, definitionsComplete);
      boolean unresolved = false;
      boolean retained = true;
      for (JnaCandidate candidate : candidates) {
        checkNativeInterrupted();
        if (candidate.parents().status == JnaAncestryStatus.UNRESOLVED) unresolved = true;
        if (retained && candidate.parents().status == JnaAncestryStatus.BINDING)
          retained = inventory.retain(candidate.method(), true);
      }
      if (unresolved)
        inventory.unknown("JNA interface ancestry could not be resolved from unique, fully examined root DEX definitions.");
    }
  }

  static Map<String, Object> manifestSplitRequirements(ZipFile archive, int manifests) {
    if (manifests != 1)
      return Map.of("status", "unknown", "reason", manifests == 0
          ? "Root AndroidManifest.xml is absent"
          : "Root AndroidManifest.xml entry name is ambiguous");
    try {
      byte[] bytes = readNativeMember(archive, archive.getEntry("AndroidManifest.xml"),
          "AndroidManifest.xml", NATIVE_MANIFEST_BYTES, "8 MiB");
      return manifestSplitFacts(new BinaryXMLParser(new RootNode(new JadxArgs()))
          .parse(new java.io.ByteArrayInputStream(bytes)).getCodeStr());
    } catch (IOException | RuntimeException failure) {
      if (failure instanceof java.util.concurrent.CancellationException) throw (RuntimeException) failure;
      String reason = "Root AndroidManifest.xml split requirements could not be read: "
          + failure.getClass().getSimpleName()
          + (failure.getMessage() == null ? "" : " (" + failure.getMessage() + ")");
      return Map.of("status", "unknown", "reason",
          reason.length() > 512 ? reason.substring(0, 512) : reason);
    }
  }

  static Map<String, Object> manifestSplitFacts(String xml) {
    Element root = manifestRoot(xml);
    String android = "http://schemas.android.com/apk/res/android";
    List<String> types = new ArrayList<>();
    for (String type : root.getAttributeNS(android, "requiredSplitTypes").split(",")) {
      if (type.isBlank()) continue;
      if (types.size() == NATIVE_SPLIT_TYPES || type.strip().length() > NATIVE_SPLIT_TYPE_CHARS)
        throw new IllegalArgumentException("requiredSplitTypes exceeds the " + NATIVE_SPLIT_TYPES
            + "-entry, " + NATIVE_SPLIT_TYPE_CHARS + "-character report allowance");
      types.add(type.strip());
    }
    boolean required = false;
    for (Node child = root.getFirstChild(); child != null; child = child.getNextSibling()) {
      if (child instanceof Element element && element.getNamespaceURI() == null
          && element.getTagName().equals("application"))
        required |= element.getAttributeNS(android, "isSplitRequired").equals("true");
    }
    return Map.of("status", "observed", "required_split_types", List.copyOf(types),
        "split_required", required);
  }

  private static boolean nativeDexEntry(String name) {
    if (name.equals("classes.dex")) return true;
    if (!name.startsWith("classes") || !name.endsWith(".dex") || name.length() <= 11) return false;
    for (int i = 7; i < name.length() - 4; i++) {
      char c = name.charAt(i);
      if (c < '0' || c > '9') return false;
    }
    return true;
  }

  private static byte[] readNativeDex(ZipFile archive, ZipEntry entry) throws IOException {
    return readNativeMember(archive, entry, "DEX", NATIVE_DEX_BYTES, "64 MiB");
  }

  private static byte[] readNativeMember(ZipFile archive, ZipEntry entry, String label,
      int maximum, String allowance) throws IOException {
    long size = entry.getSize();
    if (size < 0 || size > maximum)
      throw new IllegalArgumentException(label + " exceeds the " + allowance + " single-member read allowance");
    byte[] bytes = new byte[(int) size];
    CRC32 crc = new CRC32();
    try (InputStream input = archive.getInputStream(entry)) {
      int offset = 0;
      while (offset < bytes.length) {
        checkNativeInterrupted();
        int read = input.read(bytes, offset, Math.min(65536, bytes.length - offset));
        if (read < 0) throw new IOException(label + " is shorter than its ZIP declaration");
        if (read == 0) continue;
        crc.update(bytes, offset, read);
        offset += read;
      }
      if (input.read() != -1) throw new IOException(label + " exceeds its ZIP declaration");
    }
    if (entry.getCrc() < 0 || entry.getCrc() != crc.getValue())
      throw new IOException(label + " does not match its ZIP CRC32 declaration");
    return bytes;
  }

  static Map<String, Object> nativeDeclarations(Path apk) {
    record DexZipEntry(ZipEntry entry, int entryIndex) {}
    NativeInventory inventory = new NativeInventory();
    JnaAncestry ancestry = new JnaAncestry();
    try (ZipFile archive = new ZipFile(apk.toFile())) {
      Map<String, Integer> names = new HashMap<>();
      List<DexZipEntry> dexEntries = new ArrayList<>();
      int manifests = 0;
      int nextEntryIndex = 0;
      var directory = archive.entries();
      while (directory.hasMoreElements()) {
        checkNativeInterrupted();
        ZipEntry entry = directory.nextElement();
        int entryIndex = nextEntryIndex++;
        if (entry.isDirectory()) continue;
        String entryName = entry.getName();
        if (nativeDexEntry(entryName)) {
          inventory.dexEntries++;
          names.merge(entryName, 1, Integer::sum);
          dexEntries.add(new DexZipEntry(entry, entryIndex));
        } else if (entryName.equals("AndroidManifest.xml")) {
          manifests++;
        }
      }
      inventory.manifestSplits = manifestSplitRequirements(archive, manifests);
      inventory.retainedBytes += 64L + 6L * inventory.manifestSplits.toString().length();
      long totalBytes = 0;
      for (DexZipEntry item : dexEntries) {
        checkNativeInterrupted();
        ZipEntry entry = item.entry();
        int entryIndex = item.entryIndex();
        String path = entry.getName();
        if (names.get(path) != 1) {
          inventory.unknown("Duplicate root DEX entry name cannot be selected uniquely by the ZIP reader: " + path);
          continue;
        }
        if (entry.getSize() < 0 || entry.getSize() > NATIVE_DEX_BYTES
            || entry.getSize() > NATIVE_TOTAL_DEX_BYTES - totalBytes) {
          inventory.unknown("Root DEX member exceeds the 64 MiB member or 256 MiB total read allowance: " + path);
          continue;
        }
        totalBytes += entry.getSize();
        try {
          DexBackedDexFile dex = new NativeDex(readNativeDex(archive, entry));
          var classes = dex.getClassSection();
          Map<Integer, JnaParents> interfaceLists = new HashMap<>();
          JnaScan jna = new JnaScan(dex, inventory, path);
          for (int classIndex = 0; classIndex < classes.size(); classIndex++) {
            checkNativeInterrupted();
            DexBackedClassDef cls = classes.get(classIndex);
            String type = cls.getType();
            if (!type.startsWith("L") || !type.endsWith(";"))
              throw new IllegalArgumentException("Class definition has no reference type");
            NativeOrigin origin = null;
            JnaParents parents = ancestry.define(type, cls, classes.getOffset(classIndex), interfaceLists);
            for (int pass = 0; pass < 2; pass++) {
              Iterable<? extends DexBackedMethod> group =
                  pass == 0 ? cls.getDirectMethods(false) : cls.getVirtualMethods(false);
              for (DexBackedMethod method : group) {
                checkNativeInterrupted();
                inventory.examinedMethods++;
                if (!jna.scan(method)) return inventory.result(ancestry);
                boolean nativeMethod = (method.getAccessFlags() & 0x100) != 0;
                boolean interfaceMethod = parents != null && !ancestry.exhausted && !type.startsWith(JNA)
                    && (method.getAccessFlags() & 0x400) != 0;
                if (!nativeMethod && !interfaceMethod) continue;
                if (origin == null)
                  origin = new NativeOrigin(path, entryIndex, classIndex,
                      type.substring(1, type.length() - 1).replace('/', '.'));
                NativeMethod declaration = NativeMethod.read(origin, method, inventory.examinedMethods);
                if (nativeMethod) {
                  if (!inventory.retain(declaration, false)) return inventory.result(ancestry);
                } else {
                  ancestry.stage(parents, declaration);
                }
              }
            }
            inventory.examinedClasses++;
          }
          inventory.examinedDexEntries++;
        } catch (IOException | RuntimeException failure) {
          if (failure instanceof java.util.concurrent.CancellationException) throw (RuntimeException) failure;
          inventory.unknown("Root DEX native declarations could not be fully read from " + path + ": "
              + failure.getClass().getSimpleName()
              + (failure.getMessage() == null ? "" : " (" + failure.getMessage() + ")"));
        }
      }
    } catch (IOException failure) {
      throw new IllegalArgumentException("APK ZIP native declaration inventory could not finish its reader", failure);
    }
    return inventory.result(ancestry);
  }

  private ManifestSnapshot manifest(JadxSession current) {
    if (manifestSession != current || manifestSnapshot == null) {
      ResourceFile selected = null;
      for (ResourceFile resource : current.getResources()) {
        if (resource.getType() != ResourceType.MANIFEST
            || !resource.getOriginalName().equals("AndroidManifest.xml")) continue;
        if (selected != null)
          throw new IllegalArgumentException("Root AndroidManifest.xml resource identity is ambiguous");
        selected = resource;
      }
      if (selected == null) throw new IllegalArgumentException("Root AndroidManifest.xml not found");
      String xml = manifestText(selected);
      ManifestSnapshot snapshot = new ManifestSnapshot(xml, manifestSummary(xml));
      manifestSnapshot = snapshot;
      manifestSession = current;
    }
    return manifestSnapshot;
  }

  static String manifestText(ResourceFile resource) {
    var decompiler = resource.getDecompiler();
    RootNode root = new RootNode(decompiler.getArgs());
    root.getConstValues().setResourcesNames(decompiler.getRoot().getConstValues().getResourcesNames());
    try {
      return ResourcesLoader.decodeStream(resource,
          (size, input) -> new BinaryXMLParser(root).parse(input).getCodeStr());
    } catch (jadx.core.utils.exceptions.JadxException failure) {
      throw new IllegalArgumentException("Root AndroidManifest.xml did not decode as text", failure);
    }
  }

  private static final ThreadLocal<DocumentBuilderFactory> MANIFEST_XML_FACTORIES =
      ThreadLocal.withInitial(() -> {
        try {
          DocumentBuilderFactory factory = DocumentBuilderFactory.newDefaultNSInstance();
          factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
          factory.setXIncludeAware(false);
          factory.setAttribute(javax.xml.XMLConstants.ACCESS_EXTERNAL_DTD, "");
          factory.setAttribute(javax.xml.XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
          return factory;
        } catch (javax.xml.parsers.ParserConfigurationException failure) {
          throw new IllegalStateException("Root AndroidManifest.xml XML parser factory is unsupported", failure);
        }
      });

  static Element manifestRoot(String xml) {
    Element root;
    try {
      root = MANIFEST_XML_FACTORIES.get().newDocumentBuilder().parse(new InputSource(new StringReader(xml)))
          .getDocumentElement();
    } catch (javax.xml.parsers.ParserConfigurationException | org.xml.sax.SAXException
        | java.io.IOException failure) {
      throw new IllegalArgumentException("Root AndroidManifest.xml is not supported well-formed XML", failure);
    }
    if (!root.getTagName().equals("manifest") || root.getNamespaceURI() != null)
      throw new IllegalArgumentException("AndroidManifest.xml root must be an unnamespaced <manifest>");
    return root;
  }

  static Map<String, Object> manifestSummary(String xml) {
    Element root = manifestRoot(xml);
    String android = "http://schemas.android.com/apk/res/android";
    String minSdk = "";
    String targetSdk = "";
    List<String> permissions = new ArrayList<>();
    for (Node child = root.getFirstChild(); child != null; child = child.getNextSibling()) {
      if (!(child instanceof Element element) || element.getNamespaceURI() != null) continue;
      if (element.getTagName().equals("uses-sdk")) {
        minSdk = element.getAttributeNS(android, "minSdkVersion");
        targetSdk = element.getAttributeNS(android, "targetSdkVersion");
      } else if (element.getTagName().equals("uses-permission")
          || element.getTagName().equals("uses-permission-sdk-23")
          || element.getTagName().equals("uses-permission-sdk-m")) {
        String permission = element.getAttributeNS(android, "name");
        if (!permission.isEmpty()) permissions.add(permission);
      }
    }
    Map<String, Object> summary = new LinkedHashMap<>();
    summary.put("package", root.getAttribute("package"));
    summary.put("version_name", root.getAttributeNS(android, "versionName"));
    summary.put("version_code", root.getAttributeNS(android, "versionCode"));
    summary.put("min_sdk", minSdk);
    summary.put("target_sdk", targetSdk);
    summary.put("permissions", List.copyOf(permissions));
    return Collections.unmodifiableMap(summary);
  }

  private void indexClasses() {
    JadxSession current = session();
    if (indexedSession != current) {
      Map<String, List<ClassSnapshot>> index = new LinkedHashMap<>();
      List<ClassSnapshot> orderedList = List.of();
      if (!current.getClasses().isEmpty()) {
        JadxDecompiler decompiler = current.getClasses().get(0).getClassNode().root().getDecompiler();
        List<JavaClass> rawClasses = decompiler.getClassesWithInners();
        index = new LinkedHashMap<>(rawClasses.size() * 2);
        orderedList = new ArrayList<>(rawClasses.size());
        for (JavaClass cls : rawClasses) {
          ClassNode node = cls.getClassNode();
          List<MethodNode> rawMethods = node.getMethods();
          List<MethodSnapshot> methods;
          List<Map<String, Object>> methodSummaries;
          if (rawMethods.isEmpty()) {
            methods = List.of();
            methodSummaries = List.of();
          } else {
            List<MethodNode> ordered = new ArrayList<>(rawMethods);
            if (ordered.size() > 1) ordered.sort(Comparator.comparing(MethodNode::getAlias));
            methods = new ArrayList<>(ordered.size());
            methodSummaries = new ArrayList<>(ordered.size());
            String prevName = null;
            int overloadIndex = 0;
            for (MethodNode method : ordered) {
              String name = method.getAlias();
              overloadIndex = name.equals(prevName) ? overloadIndex + 1 : 0;
              prevName = name;
              String shortId = method.getMethodInfo().getShortId();
              String rawName = method.getMethodInfo().getName();
              if (!shortId.startsWith(rawName + "("))
                throw new IllegalStateException("JADX method ID has no raw-name prefix: " + shortId);
              String descriptor = shortId.substring(rawName.length());
              boolean isNative = method.getAccessFlags().isNative();
              boolean isAbstract = method.getAccessFlags().isAbstract();
              List<String> bodyAbsenceMarkers;
              if (isNative && isAbstract) bodyAbsenceMarkers = List.of("native_method", "abstract_method");
              else if (isNative) bodyAbsenceMarkers = List.of("native_method");
              else if (isAbstract) bodyAbsenceMarkers = List.of("abstract_method");
              else bodyAbsenceMarkers = List.of();
              List<ArgType> argTypes = method.getArgTypes();
              String signature;
              if (argTypes.isEmpty()) {
                signature = name + "(): " + method.getReturnType().toString();
              } else {
                StringBuilder sigBuilder = new StringBuilder(name.length() + 32);
                sigBuilder.append(name).append('(');
                for (int i = 0; i < argTypes.size(); i++) {
                  if (i > 0) sigBuilder.append(", ");
                  sigBuilder.append(argTypes.get(i).toString());
                }
                sigBuilder.append("): ").append(method.getReturnType().toString());
                signature = sigBuilder.toString();
              }
              List<String> accessFlags = new ArrayList<>(5);
              if (isAbstract) accessFlags.add("abstract");
              if (method.getAccessFlags().isBridge()) accessFlags.add("bridge");
              if (isNative) accessFlags.add("native");
              if (method.getAccessFlags().isStatic()) accessFlags.add("static");
              if (method.getAccessFlags().isSynthetic()) accessFlags.add("synthetic");
              Map<String, Object> methodSummary = Map.of(
                  "name", name, "raw_name", rawName, "signature", signature,
                  "dex_descriptor", descriptor,
                  "is_constructor", method.isConstructor(),
                  "access_flags", List.copyOf(accessFlags), "def_pos", 0);
              methods.add(new MethodSnapshot(method, name, rawName, shortId, overloadIndex,
                  bodyAbsenceMarkers, methodSummary));
              methodSummaries.add(methodSummary);
            }
            methods = Collections.unmodifiableList(methods);
            methodSummaries = Collections.unmodifiableList(methodSummaries);
          }
          List<FieldNode> rawFields = node.getFields();
          List<Map<String, Object>> fields;
          List<Map<String, Object>> valuedFieldsList = null;
          if (rawFields.isEmpty()) {
            fields = List.of();
          } else {
            List<FieldNode> orderedFields = new ArrayList<>(rawFields);
            if (orderedFields.size() > 1) orderedFields.sort(Comparator.comparing(FieldNode::getAlias));
            fields = new ArrayList<>(orderedFields.size());
            for (int i = 0; i < orderedFields.size(); i++) {
              FieldNode field = orderedFields.get(i);
              Map<String, Object> entry = Map.of("name", field.getAlias(),
                  "raw_name", field.getFieldInfo().getName(),
                  "type", field.getType().toString(),
                  "dex_type", TypeGen.signature(field.getFieldInfo().getType()), "def_pos", 0);
              fields.add(entry);
              Map<String, Object> value = dexStaticValue(field);
              if (value != null) {
                if (valuedFieldsList == null) {
                  valuedFieldsList = new ArrayList<>(orderedFields.size());
                  for (int j = 0; j < i; j++) valuedFieldsList.add(fields.get(j));
                }
                Map<String, Object> valued = new LinkedHashMap<>(entry);
                valued.put("dex_static_value", value);
                valuedFieldsList.add(Collections.unmodifiableMap(valued));
              } else if (valuedFieldsList != null) {
                valuedFieldsList.add(entry);
              }
            }
            fields = Collections.unmodifiableList(fields);
          }
          List<ClassNode> rawInners = node.getInnerClasses();
          List<String> inner;
          List<String> innerRaw;
          if (rawInners.isEmpty()) {
            inner = List.of();
            innerRaw = List.of();
          } else {
            List<String> innerList = new ArrayList<>(rawInners.size());
            List<String> innerRawList = new ArrayList<>(rawInners.size());
            for (ClassNode innerNode : rawInners) {
              innerList.add(innerNode.getFullName());
              innerRawList.add(innerNode.getRawName());
            }
            inner = Collections.unmodifiableList(innerList);
            innerRaw = Collections.unmodifiableList(innerRawList);
          }
          Map<String, Object> summary = Map.of(
              "full_name", cls.getFullName(), "raw_name", cls.getRawName(), "name", cls.getName(),
              "method_count", methods.size(), "field_count", fields.size(),
              "inner_class_count", inner.size(), "inner_classes", inner, "inner_class_raw_names", innerRaw,
              "methods", methodSummaries, "fields", fields);
          Map<String, Object> summaryWithValues = summary;
          if (valuedFieldsList != null) {
            Map<String, Object> copy = new LinkedHashMap<>(summary);
            copy.put("fields", Collections.unmodifiableList(valuedFieldsList));
            summaryWithValues = Collections.unmodifiableMap(copy);
          }
          ClassSnapshot snapshot = new ClassSnapshot(cls, methods, summary, summaryWithValues);
          orderedList.add(snapshot);
          index.computeIfAbsent(cls.getFullName(), ignored -> new ArrayList<>(1)).add(snapshot);
          if (!cls.getRawName().equals(cls.getFullName()))
            index.computeIfAbsent(cls.getRawName(), ignored -> new ArrayList<>(1)).add(snapshot);
        }
        if (orderedList.size() > 1)
          orderedList.sort(Comparator.comparing(source -> source.node().getRawName()));
      }
      classes = Collections.unmodifiableMap(index);
      orderedClasses = Collections.unmodifiableList(orderedList);
      indexedSession = current;
    }
  }

  private ClassSnapshot selected(JsonObject args) {
    indexClasses();
    String name = string(args, "class_name");
    List<ClassSnapshot> candidates = classes.get(name);
    if (candidates == null) throw new InputFailure("class_name", "Exact class not found: " + name
        + "; use search_android_classes to discover fully qualified names.");
    if (candidates.size() != 1) throw new InputFailure("class_name", "Ambiguous metadata class identity: " + name
        + "; raw identities: " + candidates.stream().map(candidate -> candidate.node().getRawName()).toList());
    return candidates.get(0);
  }

  private static Map<String, Object> dexStaticValue(FieldNode field) {
    if (!field.getAccessFlags().isStatic() || !field.getAccessFlags().isFinal()) return null;
    EncodedValue encoded = field.get(JadxAttrType.CONSTANT_VALUE);
    if (encoded == null) return null;
    Object value = encoded.getValue();
    return switch (encoded.getType()) {
      case ENCODED_BOOLEAN -> Map.of("type", "boolean", "value", value);
      case ENCODED_BYTE -> Map.of("type", "byte", "value", value);
      case ENCODED_SHORT -> Map.of("type", "short", "value", value);
      case ENCODED_CHAR -> Map.of("type", "char", "value", (int) (Character) value);
      case ENCODED_INT -> Map.of("type", "int", "value", value);
      case ENCODED_LONG -> Map.of("type", "long", "value", value.toString());
      case ENCODED_FLOAT -> Map.of("type", "float", "value", value.toString());
      case ENCODED_DOUBLE -> Map.of("type", "double", "value", value.toString());
      case ENCODED_STRING -> Map.of("type", "string", "value", value);
      default -> null;
    };
  }

  private List<MethodSnapshot> methods(ClassSnapshot cls, JsonObject args) {
    String name = string(args, "method_name");
    List<MethodSnapshot> result = cls.methods().stream().filter(method -> method.name().equals(name)).toList();
    if (result.isEmpty()) throw new InputFailure("method_name", "Method not found: " + name
        + "; use inspect_android_class to discover available methods.");
    return result;
  }

  private JavaMethod method(ClassSnapshot cls, MethodSnapshot selected) {
    JavaNode resolved = cls.node().getClassNode().root().getDecompiler().getJavaNodeByRef(selected.methodNode());
    if (!(resolved instanceof JavaMethod result))
      throw new IllegalArgumentException("Method identity no longer available: " + selected.shortId());
    return result;
  }

  private JadxSession.SmartCode methodBody(JadxSession current, ClassSnapshot cls,
      MethodSnapshot selected, JavaMethod method) {
    if (!selected.bodyAbsenceMarkers().isEmpty())
      return new JadxSession.SmartCode("", "java", false, selected.bodyAbsenceMarkers());
    if (selected.shortId().equals("<clinit>()V"))
      return exactMethodSmali(current, cls, selected, List.of("static_initializer_disassembly"));
    String java = current.getMethodSource(method);
    if (java.startsWith("// ERROR:")) throw new IllegalArgumentException(java);
    if (java.isEmpty() || java.equals(
        "// method exists but has no decompiled body (native/abstract)"))
      return exactMethodSmali(current, cls, selected, List.of("java_body_unavailable"));
    List<String> markers = DecompileFailureKt.detectDecompileFailure(java);
    if (markers.stream().anyMatch(DecompileFailureKt.getSTRONG_FAILURE_MARKERS()::contains))
      return exactMethodSmali(current, cls, selected, markers);
    return new JadxSession.SmartCode(
        TextUtilKt.truncateToBytes(java, current.getMaxSourceBytes()), "java", false, markers);
  }

  private JadxSession.SmartCode exactMethodSmali(JadxSession current, ClassSnapshot cls,
      MethodSnapshot selected, List<String> markers) {
    JadxSession.MethodSmali smali = current.getMethodSmali(cls.node(), selected.rawName());
    String block = selectMethodSmali(smali, selected.shortId());
    return new JadxSession.SmartCode(
        TextUtilKt.truncateToBytes(block, current.getMaxSourceBytes()), "smali", true, markers);
  }

  private static final class MethodDisassemblyUnavailable extends IllegalArgumentException {
    MethodDisassemblyUnavailable(String message) { super(message); }
  }

  private static String selectMethodSmali(JadxSession.MethodSmali smali, String shortId) {
    if (!smali.getFound()) {
      String reason = "JADX could not disassemble " + shortId
          + (smali.getNote() == null ? "" : ": " + smali.getNote());
      if (Thread.currentThread().isInterrupted()) throw new IllegalArgumentException(reason);
      throw new MethodDisassemblyUnavailable(reason);
    }
    List<String> matches = smali.getBlocks().stream().filter(block -> {
      String header = block.lines().findFirst().orElse("").strip();
      return header.startsWith(".method ") && header.endsWith(" " + shortId);
    }).toList();
    if (matches.size() != 1)
      throw new MethodDisassemblyUnavailable("Disassembly could not establish one selected method: " + shortId);
    String block = matches.get(0);
    if (!block.stripTrailing().endsWith("\n.end method"))
      throw new MethodDisassemblyUnavailable("Selected method disassembly is incomplete: " + shortId);
    return block;
  }

  private static final int MAX_XREF_TEXT_BYTES = 8 * 1024 * 1024 - 1024;
  private static final int MAX_EXTERNAL_XREF_BYTES = MAX_XREF_TEXT_BYTES / 8;
  private static int escapedJsonBytes(Object value) {
    return JSON.toJson(JSON.toJson(value)).getBytes(StandardCharsets.UTF_8).length;
  }

  static long doubleEscapedStringBytes(String text) {
    long bytes = 0;
    int length = text.length();
    for (int i = 0; i < length; i++) {
      char c = text.charAt(i);
      if (c < 0x80) {
        if (c == '"' || c == '\\') bytes += 4;
        else if (c == '\b' || c == '\t' || c == '\n' || c == '\f' || c == '\r') bytes += 3;
        else if (c < 0x20 || c == '<' || c == '>' || c == '&' || c == '=' || c == '\'') bytes += 7;
        else bytes += 1;
      } else if (c < 0x800) {
        bytes += 2;
      } else if (c == '\u2028' || c == '\u2029') {
        bytes += 7;
      } else if (Character.isHighSurrogate(c) && i + 1 < length && Character.isLowSurrogate(text.charAt(i + 1))) {
        bytes += 4;
        i++;
      } else if (Character.isSurrogate(c)) {
        bytes += 1;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  private static int intDigits(int value) {
    if (value < 0) return value == Integer.MIN_VALUE ? 11 : 1 + intDigits(-value);
    if (value < 10) return 1;
    if (value < 100) return 2;
    if (value < 1000) return 3;
    if (value < 10000) return 4;
    if (value < 100000) return 5;
    if (value < 1000000) return 6;
    if (value < 10000000) return 7;
    if (value < 100000000) return 8;
    if (value < 1000000000) return 9;
    return 10;
  }

  private static final class InvokeBudget {
    long remaining;
    InvokeBudget(long remaining) { this.remaining = Math.max(0, remaining); }
    boolean fitsText(long characters) {
      return remaining >= 256 && characters <= (remaining - 256) / 12;
    }
    boolean admitBytes(long bytes) {
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    }
    boolean admit(Map<String, Object> site) {
      long bound = 256;
      for (Object value : site.values())
        if (value instanceof String text) bound += 12L * text.length();
      if (bound > remaining) return false;
      long bytes = escapedJsonBytes(site) - 2L + 1L;
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    }
  }
  private record DirectInvokes(List<Map<String, Object>> sites, boolean exhaustive) {}

  @FunctionalInterface private interface InvokeVisitor {
    void accept(MethodInfo target, int offset, int index, Opcode opcode);
  }

  private static final boolean[] INVOKE_OPCODES;
  static {
    Opcode[] values = Opcode.values();
    INVOKE_OPCODES = new boolean[values.length];
    for (Opcode opcode : values) {
      if (opcode.name().startsWith("INVOKE_")) INVOKE_OPCODES[opcode.ordinal()] = true;
    }
  }

  private static void visitInvokes(MethodNode node, InvokeVisitor visitor) {
    checkNativeInterrupted();
    ICodeReader code = node.getCodeReader();
    if (code == null) return;
    code.visitInstructions(insn -> {
      checkNativeInterrupted();
      Opcode opcode = insn.getOpcode();
      if (!INVOKE_OPCODES[opcode.ordinal()] || insn.getIndexType() != InsnIndexType.METHOD_REF) return;
      insn.decode();
      IMethodRef ref = insn.getIndexAsMethod();
      visitor.accept(MethodInfo.fromRef(node.root(), ref), insn.getOffset(), insn.getIndex(), opcode);
    });
  }

  private static DirectInvokes directInvokes(JavaMethod source, MethodInfo target, InvokeBudget budget) {
    return directInvokes(source.getMethodNode(), target, budget);
  }

  private static void visitDirectInvokes(MethodNode node, MethodInfo target, InvokeVisitor visitor) {
    String targetRawFullId = target.getRawFullId();
    visitInvokes(node, (referenced, offset, index, opcode) -> {
      if (referenced.getRawFullId().equals(targetRawFullId))
        visitor.accept(referenced, offset, index, opcode);
    });
  }

  private static DirectInvokes directInvokes(MethodNode node, MethodInfo target, InvokeBudget budget) {
    if (node.getCodeReader() == null) return null;
    List<Map<String, Object>> sites = new ArrayList<>();
    boolean[] exhaustive = {true};
    String dexEntry = node.getInputFileName();
    String sourceRawMethodId = node.getMethodInfo().getRawFullId();
    long fixedBytes = 115L + doubleEscapedStringBytes(dexEntry) + doubleEscapedStringBytes(sourceRawMethodId);
    visitDirectInvokes(node, target, (referenced, offset, index, opcode) -> {
      String opcodeName = opcode.name();
      long siteBytes = fixedBytes + opcodeName.length() + intDigits(offset) + intDigits(index);
      if (budget.admitBytes(siteBytes)) {
        sites.add(Map.of(
            "dex_entry", dexEntry,
            "source_raw_method_id", sourceRawMethodId,
            "dex_code_unit_offset", offset,
            "dex_method_index", index,
            "opcode", opcodeName));
      } else {
        exhaustive[0] = false;
      }
    });
    return new DirectInvokes(sites, exhaustive[0]);
  }

  private List<ClassSnapshot> sourceClasses() {
    indexClasses();
    return orderedClasses;
  }

  private static long displayTypeCharacters(ArgType type) {
    if (type.isArray())
      return 2L * type.getArrayDimension() + displayTypeCharacters(type.getArrayRootElement());
    if (type.isPrimitive()) return type.getPrimitiveType().getLongName().length();
    if (type.isObject() && !type.isGeneric() && !type.isGenericType()) return type.getObject().length();
    throw new IllegalArgumentException("External prototype contains a non-DEX type");
  }

  private static Map<String, Object> externalMethodSummary(MethodInfo info, InvokeBudget budget) {
    String name = info.getName();
    long signatureCharacters = name.length() + 4L + displayTypeCharacters(info.getReturnType())
        + 2L * Math.max(0, info.getArgsCount() - 1);
    List<ArgType> argTypes = info.getArgumentsTypes();
    for (ArgType type : argTypes) signatureCharacters += displayTypeCharacters(type);
    long descriptorCharacters = info.getShortId().length() - (long) name.length();
    if (!budget.fitsText(2L * name.length() + descriptorCharacters + signatureCharacters))
      throw new ReferenceLimit("method_inventory");
    String descriptor = info.getShortId().substring(name.length());
    String signature;
    if (argTypes.isEmpty()) {
      signature = name + "(): " + info.getReturnType();
    } else {
      StringBuilder sigBuilder = new StringBuilder((int) Math.min(signatureCharacters, 4096L));
      sigBuilder.append(name).append('(');
      for (int i = 0; i < argTypes.size(); i++) {
        if (i > 0) sigBuilder.append(", ");
        sigBuilder.append(argTypes.get(i).toString());
      }
      sigBuilder.append("): ").append(info.getReturnType());
      signature = sigBuilder.toString();
    }
    Map<String, Object> summary = Map.of("name", name, "raw_name", name, "signature", signature,
        "dex_descriptor", descriptor, "is_constructor", info.isConstructor(), "def_pos", 0);
    if (!budget.admit(summary)) throw new ReferenceLimit("method_inventory");
    return summary;
  }

  private List<ExternalMethod> externalMethods(JsonObject args) {
    String className = string(args, "class_name");
    String methodName = string(args, "method_name");
    JadxSession current = session();
    if (externalInventory != null && externalInventory.session() == current
        && externalInventory.className().equals(className) && externalInventory.methodName().equals(methodName))
      return externalInventory.methods();
    externalInventory = null;
    SortedMap<String, ExternalMethod> methods = new TreeMap<>();
    Map<String, List<ExternalCallerTarget>> callersByShortId = new HashMap<>();
    int indexedCallerEntries = 0;
    boolean[] observedClass = {false};
    InvokeBudget budget = new InvokeBudget(MAX_EXTERNAL_XREF_BYTES
        - 4096L - 12L * (className.length() + (long) methodName.length()));
    final class MethodScanState {
      String firstShortId;
      Set<String> extraShortIds;
      boolean callersIndexed = true;
      int indexedEntries = 0;
    }
    MethodScanState scanState = new MethodScanState();
    for (ClassSnapshot source : sourceClasses()) {
      for (MethodSnapshot selected : source.methods()) {
        scanState.firstShortId = null;
        if (scanState.extraShortIds != null) scanState.extraShortIds.clear();
        visitInvokes(selected.methodNode(), (info, offset, index, opcode) -> {
          if (!info.getDeclClass().getRawName().equals(className)) return;
          observedClass[0] = true;
          if (!info.getName().equals(methodName)) return;
          String shortId = info.getShortId();
          if (!methods.containsKey(shortId))
            methods.put(shortId, new ExternalMethod(info, externalMethodSummary(info, budget)));
          if (!scanState.callersIndexed) return;
          boolean recordCaller = false;
          if (scanState.firstShortId == null) {
            scanState.firstShortId = shortId;
            recordCaller = true;
          } else if (!scanState.firstShortId.equals(shortId)) {
            if (scanState.extraShortIds == null) scanState.extraShortIds = new HashSet<>();
            recordCaller = scanState.extraShortIds.add(shortId);
          }
          if (!recordCaller) return;
          if (scanState.indexedEntries >= maxExternalCallerIndexEntries) {
            scanState.callersIndexed = false;
            callersByShortId.clear();
            return;
          }
          scanState.indexedEntries++;
          callersByShortId.computeIfAbsent(shortId, ignored -> new ArrayList<>())
              .add(new ExternalCallerTarget(source, selected));
        });
      }
    }
    if (!observedClass[0]) throw new InputFailure("class_name",
        "No APK definition or direct DEX invoke references the exact class: " + className);
    if (methods.isEmpty()) throw new InputFailure("method_name",
        "No direct DEX invoke references " + className + "." + methodName);
    List<ExternalMethod> result = List.copyOf(methods.values());
    externalInventory = new ExternalInventory(current, className, methodName, result,
        scanState.callersIndexed ? Collections.unmodifiableMap(callersByShortId) : null);
    return result;
  }

  private Map<String, Object> externalSummary(JsonObject args) {
    List<ExternalMethod> methods = externalMethods(args);
    return Map.of("class_name", string(args, "class_name"), "reference_target", "external",
        "observed_method_count", methods.size(),
        "prototypes", methods.stream().map(ExternalMethod::summary).toList());
  }

  private record ExternalCaller(MethodNode node, Map<String, Object> row) {}

  private void appendExternalCaller(ClassSnapshot source, MethodSnapshot candidate,
      InvokeBudget budget, List<ExternalCaller> callers) {
    String className = String.valueOf(source.summary().get("full_name"));
    if (classes.get(className).size() != 1)
      throw new IllegalArgumentException("External caller has an ambiguous APK class identity: " + className);
    Map<String, Object> row = new LinkedHashMap<>(Map.of(
        "kind", "method", "name", candidate.name(), "full_name", className + "." + candidate.name(),
        "containing_class", className, "top_class", source.node().getTopParentClass().getFullName(),
        "def_pos", 0, "source_selector", Map.of("class_name", className,
            "method_name", candidate.name(), "overload_index", candidate.overloadIndex()),
        "direct_invokes", List.of(), "direct_invokes_exhaustive", false));
    if (!budget.admit(row)) throw new ReferenceLimit("caller_inventory");
    callers.add(new ExternalCaller(candidate.methodNode(), row));
  }

  private List<ExternalCaller> externalCallers(ExternalInventory inventory, MethodInfo target, InvokeBudget budget) {
    Map<String, List<ExternalCallerTarget>> indexedCallers = inventory.callersByShortId();
    if (indexedCallers != null) {
      List<ExternalCallerTarget> targets = indexedCallers.getOrDefault(target.getShortId(), List.of());
      List<ExternalCaller> callers = new ArrayList<>(targets.size());
      for (ExternalCallerTarget callerTarget : targets)
        appendExternalCaller(callerTarget.owner(), callerTarget.method(), budget, callers);
      return List.copyOf(callers);
    }
    List<ExternalCaller> callers = new ArrayList<>();
    for (ClassSnapshot source : sourceClasses()) {
      for (MethodSnapshot candidate : source.methods()) {
        boolean[] invokes = {false};
        visitDirectInvokes(candidate.methodNode(), target, (referenced, offset, index, opcode) -> invokes[0] = true);
        if (invokes[0]) appendExternalCaller(source, candidate, budget, callers);
      }
    }
    return List.copyOf(callers);
  }

  private Map<String, Object> externalReferences(JsonObject args) {
    List<ExternalMethod> methods = externalMethods(args);
    if (methods.size() != 1 && !args.has("overload_index"))
      throw new InputFailure("overload_index", "Select one of " + methods.size() + " observed external prototypes");
    int index = integer(args, "overload_index", 0);
    if (index >= methods.size()) throw new InputFailure("overload_index", "External prototype index out of range: " + index);
    ExternalMethod method = methods.get(index);
    MethodInfo target = method.info();
    Map<String, Object> selected = method.summary();
    InvokeBudget budget = new InvokeBudget(MAX_EXTERNAL_XREF_BYTES
        - 4096L - escapedJsonBytes(selected));
    List<ExternalCaller> callers = externalCallers(externalInventory, target, budget);
    List<Map<String, Object>> items = new ArrayList<>();
    for (ExternalCaller caller : callers) {
      DirectInvokes invokes = directInvokes(caller.node(), target, budget);
      caller.row().put("direct_invokes", invokes.sites());
      caller.row().put("direct_invokes_exhaustive", invokes.exhaustive());
      items.add(caller.row());
    }
    Map<String, Object> result = new LinkedHashMap<>();
    result.put("target", string(args, "class_name") + "." + target.getName());
    result.put("reference_target", "external");
    result.put("reference_scope", "direct_dex_invokes");
    result.put("dex_descriptor", selected.get("dex_descriptor"));
    result.put("reported_signature", selected.get("signature"));
    result.put("overload_index", index);
    result.put("total", items.size());
    result.put("count", items.size());
    result.put("resolve_line", false);
    result.put("items", items);
    return result;
  }

  private CallToolResult handle(String name, kotlinx.serialization.json.JsonObject input) {
    JsonObject args = JsonParser.parseString(input.toString()).getAsJsonObject();
    if (name.equals("rea_jvm_status")) return json(Map.of(
        "engine_reported_version", BuildInfo.VERSION,
        "max_heap_bytes", Runtime.getRuntime().maxMemory(),
        "available_processors", Runtime.getRuntime().availableProcessors(),
        "java_version", System.getProperty("java.version"),
        "metadata_scope", "parsed_members"));
    if (name.equals("rea_native_declarations"))
      return json(nativeDeclarations(Path.of(string(args, "path"))));
    JadxSession current = session();
    if (name.equals("get_app_info")) return json(manifest(current).summary());
    if (name.equals("get_android_manifest"))
      return text(TextUtilKt.truncateToBytes(manifest(current).text(), current.getMaxSourceBytes()), false);
    if (name.equals("list_classes")) {
      List<String> names = current.getClassFqns();
      String query = args.has("query") ? string(args, "query") : "";
      int offset = integer(args, "offset", 0);
      int limit = integer(args, "limit", 200);
      int start = Math.min(offset, names.size());
      int end = start;
      List<String> items;
      if (query.isEmpty()) {
        end = (int) Math.min((long) start + limit, names.size());
        items = names.subList(start, end);
      } else {
        items = new ArrayList<>();
        while (end < names.size() && items.size() < limit) {
          String nameInInventory = names.get(end++);
          if (nameInInventory.contains(query)) items.add(nameInInventory);
        }
      }
      return json(Map.of("total_classes", names.size(), "next_offset", end,
          "scope", "top_level", "offset", offset, "limit", limit,
          "items", items));
    }
    indexClasses();
    if (flag(args, "reference_target") && !classes.containsKey(string(args, "class_name"))) {
      if (name.equals("get_class_summary")) return json(externalSummary(args));
      if (name.equals("get_xrefs_to_method")) return json(externalReferences(args));
      throw new InputFailure("class_name", "External prototypes are only available to method reference queries");
    }
    ClassSnapshot cls = selected(args);
    if (name.equals("get_class_summary"))
      return json(flag(args, "dex_static_values") ? cls.summaryWithValues() : cls.summary());
    if (name.equals("get_method_body")) {
      List<MethodSnapshot> overloads = methods(cls, args);
      int index = integer(args, "overload_index", 0);
      if (index >= overloads.size()) throw new InputFailure("overload_index", "overload_index out of range: " + index);
      MethodSnapshot selected = overloads.get(index);
      JavaMethod method = method(cls, selected);
      Map<String, Object> result = new LinkedHashMap<>(Map.of(
          "class_name", cls.summary().get("full_name"),
          "method_name", selected.name(), "full_name", method.getFullName(),
          "dex_descriptor", selected.summary().get("dex_descriptor"),
          "overload_index", index, "overload_count", overloads.size()));
      try {
        JadxSession.SmartCode code = methodBody(current, cls, selected, method);
        result.putAll(Map.of("mode", code.getKind(), "fell_back", code.getFellBack(),
            "markers", code.getMarkers(), "body", code.getText()));
      } catch (MethodDisassemblyUnavailable failure) {
        result.put("mode", "unavailable");
        result.put("body_unavailable_reason", failure.getMessage());
      }
      return json(result);
    }
    List<JavaNode> uses;
    String target = (String) cls.summary().get("full_name");
    MethodSnapshot selectedMethod = null;
    int overloadIndex = 0;
    if (name.equals("get_xrefs_to_class")) uses = cls.node().getUseIn();
    else {
      List<MethodSnapshot> overloads = methods(cls, args);
      if (overloads.size() != 1 && !args.has("overload_index"))
        throw new InputFailure("overload_index", "Select one of " + overloads.size() + " method overloads");
      overloadIndex = integer(args, "overload_index", 0);
      if (overloadIndex >= overloads.size())
        throw new InputFailure("overload_index", "overload_index out of range: " + overloadIndex);
      selectedMethod = overloads.get(overloadIndex);
      target += "." + selectedMethod.name();
      uses = method(cls, selectedMethod).getUseIn();
    }
    MethodInfo targetInfo = selectedMethod == null ? null : method(cls, selectedMethod).getMethodNode().getMethodInfo();
    List<Map<String, Object>> items = uses.stream().map(node -> {
      Map<String, Object> item = new LinkedHashMap<>(current.describeUsage(node, false));
      if (targetInfo != null && node instanceof JavaMethod) {
        item.put("direct_invokes", List.of());
        item.put("direct_invokes_exhaustive", false);
      }
      return item;
    }).toList();
    Map<String, Object> result = new LinkedHashMap<>(Map.of("target", target,
        "total", uses.size(), "count", items.size(), "resolve_line", false, "items", items));
    if (selectedMethod != null) {
      result.put("overload_index", overloadIndex);
      result.put("reported_signature", selectedMethod.summary().get("signature"));
    }
    if (targetInfo != null) {
      InvokeBudget budget = new InvokeBudget(MAX_XREF_TEXT_BYTES - escapedJsonBytes(result));
      for (int index = 0; index < uses.size(); index++) {
        if (!(uses.get(index) instanceof JavaMethod source)) continue;
        DirectInvokes invokes = directInvokes(source, targetInfo, budget);
        Map<String, Object> item = items.get(index);
        if (invokes == null) {
          item.remove("direct_invokes");
          item.remove("direct_invokes_exhaustive");
        } else {
          item.put("direct_invokes", invokes.sites());
          item.put("direct_invokes_exhaustive", invokes.exhaustive());
        }
      }
    }
    return json(result);
  }

  private static final kotlinx.serialization.json.JsonObject CLASS_NAME_PROPERTY =
      property("string", "Exact class name.");
  private static final kotlinx.serialization.json.JsonObject METHOD_NAME_PROPERTY =
      property("string", "Method name inside the selected class.");
  private static final kotlinx.serialization.json.JsonObject OVERLOAD_INDEX_PROPERTY =
      property("integer", "0-based index when the name is overloaded; omit for the single overload.");

  private static kotlinx.serialization.json.JsonObject property(String type, String description) {
    return new kotlinx.serialization.json.JsonObject(Map.of(
        "type", kotlinx.serialization.json.JsonElementKt.JsonPrimitive(type),
        "description", kotlinx.serialization.json.JsonElementKt.JsonPrimitive(description)));
  }

  private static void registerBridgeTool(Server server, ReaJadxBridge bridge, String name,
      ToolSchema schema, String description) {
    Tool tool = new Tool(name, schema, description, null, null, null, null, null, null);
    server.addTool(tool, (connection, request, continuation) -> {
      try { return bridge.handle(name, request.getArguments()); }
      catch (InputFailure error) { return text(JSON.toJson(Map.of(
          "kind", "invalid-input", "field", error.field, "message", error.getMessage())), true); }
      catch (ReferenceLimit error) { return text(JSON.toJson(Map.of(
          "kind", "reference-output-limit", "stage", error.stage,
          "limit_bytes", MAX_EXTERNAL_XREF_BYTES)), true); }
      catch (IllegalArgumentException error) { return text(error.getMessage(), true); }
    });
  }

  public static void main(String[] args) throws Exception {
    PrintStream protocolOut = System.out;
    System.setOut(System.err);
    SessionConfig defaults = new SessionConfig(
        1048576, 0, 90000L, 1, List.of(), List.of(), 64, ResourceMode.FULL);
    SessionHolder holder = new SessionHolder(defaults);
    ServerCapabilities capabilities = new ServerCapabilities(
        new ServerCapabilities.Tools(null), null, null, null, null, null, null, Map.of());
    Server server = new Server(new Implementation(BRIDGE_NAME, BRIDGE_VERSION, null, null, null),
        new ServerOptions(capabilities), "", ignored -> Unit.INSTANCE);
    SessionToolsKt.registerSessionTools(server, holder);
    ClassToolsKt.registerClassTools(server, holder);
    MethodToolsKt.registerMethodTools(server, holder);
    XrefToolsKt.registerXrefTools(server, holder);
    ReaJadxBridge bridge = new ReaJadxBridge(holder);
    Tool loadTool = server.getTools().get("load_apk").getTool();
    server.removeTool("load_apk");
    server.addTool(loadTool, (connection, request, continuation) ->
        bridge.load(request.getArguments(), defaults, continuation));
    List<String> reimplementedTools = List.of(
        "list_classes", "get_class_summary", "get_method_body",
        "get_xrefs_to_class", "get_xrefs_to_method");
    Set<String> consumed = new HashSet<>(reimplementedTools);
    consumed.add("load_apk");
    for (String name : new ArrayList<>(server.getTools().keySet()))
      if (!consumed.contains(name)) server.removeTool(name);
    Tool diagnostics = new Tool("rea_jvm_status",
        new ToolSchema(null, new kotlinx.serialization.json.JsonObject(Map.of()), List.of(), null),
        "Observed worker JVM and metadata scope", null, null, null, null, null, null);
    server.addTool(diagnostics, (connection, request, continuation) -> bridge.handle("rea_jvm_status", request.getArguments()));
    registerBridgeTool(server, bridge, "rea_native_declarations",
        new ToolSchema(null, new kotlinx.serialization.json.JsonObject(Map.of("path",
            new kotlinx.serialization.json.JsonObject(Map.of("type",
                kotlinx.serialization.json.JsonElementKt.JsonPrimitive("string"))))), List.of("path"), null),
        "Original ACC_NATIVE declarations from the admitted APK's standard root DEX members, without loading or decompiling the APK.");
    for (String name : List.of("get_app_info", "get_android_manifest")) {
      String description = name.equals("get_app_info")
          ? "Namespace-aware summary of the exact root AndroidManifest.xml resource."
          : "Exact decoded root AndroidManifest.xml text, bounded by the session source byte limit.";
      registerBridgeTool(server, bridge, name,
          new ToolSchema(null, new kotlinx.serialization.json.JsonObject(Map.of()), List.of(), null), description);
    }
    for (String name : reimplementedTools) {
      server.removeTool(name);
      Map<String, kotlinx.serialization.json.JsonElement> properties = new LinkedHashMap<>();
      List<String> required;
      switch (name) {
        case "list_classes" -> {
          properties.put("offset", property("integer", "Inventory position to start listing from."));
          properties.put("limit", property("integer", "Maximum matching class names to return."));
          properties.put("query", property("string", "Case-sensitive substring matched against top-level class names; omit or leave empty to inventory every name."));
          required = List.of();
        }
        case "get_class_summary" -> {
          properties.put("class_name", CLASS_NAME_PROPERTY);
          properties.put("method_name", property("string", "Method whose referenced prototypes are returned; only read when reference_target selects a class outside the APK."));
          properties.put("reference_target", property("boolean", "Return referenced prototypes for a class outside the APK instead of parsed members."));
          properties.put("dex_static_values", property("boolean", "Include encoded static final field values."));
          required = List.of("class_name");
        }
        case "get_method_body" -> {
          properties.put("class_name", CLASS_NAME_PROPERTY);
          properties.put("method_name", METHOD_NAME_PROPERTY);
          properties.put("overload_index", OVERLOAD_INDEX_PROPERTY);
          required = List.of("class_name", "method_name");
        }
        case "get_xrefs_to_class" -> {
          properties.put("class_name", CLASS_NAME_PROPERTY);
          required = List.of("class_name");
        }
        case "get_xrefs_to_method" -> {
          properties.put("class_name", CLASS_NAME_PROPERTY);
          properties.put("method_name", METHOD_NAME_PROPERTY);
          properties.put("overload_index", OVERLOAD_INDEX_PROPERTY);
          properties.put("reference_target", property("boolean", "Return referenced prototypes for a class outside the APK instead of resolved cross-references."));
          required = List.of("class_name", "method_name");
        }
        default -> throw new IllegalStateException("Unhandled reimplemented tool: " + name);
      }
      String description = switch (name) {
        case "list_classes" -> "Pages of case-sensitive matching top-level class names; offset and next_offset are inventory positions, limit bounds matching rows. Omitted or empty query inventories all names.";
        case "get_class_summary" -> "Parsed member metadata for one exact class name; no source generation. Set dex_static_values to include encoded static final field values.";
        case "get_method_body" -> "Source for an exact class and stable same-name overload index; static initializers use smali to preserve folded field initialization.";
        case "get_xrefs_to_class", "get_xrefs_to_method" -> "Complete static using-node inventory for an exact class or selected method overload; one node may contain multiple invoke instructions, and source lines are unresolved.";
        default -> throw new IllegalStateException("Unhandled reimplemented tool: " + name);
      };
      registerBridgeTool(server, bridge, name,
          new ToolSchema(null, new kotlinx.serialization.json.JsonObject(properties),
              required, null), description);
    }
    CountDownLatch done = new CountDownLatch(1);
    server.onClose(() -> { done.countDown(); return Unit.INSTANCE; });
    CountDownLatch sessionRegistered = new CountDownLatch(1);
    InputStream input = new FilterInputStream(System.in) {
      @Override public int read(byte[] bytes, int offset, int length) throws IOException {
        try { sessionRegistered.await(); }
        catch (InterruptedException error) { throw new InterruptedIOException(); }
        return super.read(bytes, offset, length);
      }
    };
    StdioServerTransport transport = new StdioServerTransport(
        CoreKt.buffered(JvmCoreKt.asSource(input)),
        CoreKt.buffered(JvmCoreKt.asSink(protocolOut)));
    transport.onClose(() -> { done.countDown(); return Unit.INSTANCE; });
    ServerSession connection = null;
    try {
      connection = BuildersKt.runBlocking(EmptyCoroutineContext.INSTANCE,
          (scope, continuation) -> server.createSession(transport, continuation));
      sessionRegistered.countDown();
      done.await();
    } finally {
      try {
        if (connection != null) {
          ServerSession connected = connection;
          BuildersKt.runBlocking(EmptyCoroutineContext.INSTANCE,
              (scope, continuation) -> connected.close(continuation));
        }
      } finally {
        try {
          BuildersKt.runBlocking(EmptyCoroutineContext.INSTANCE,
              (scope, continuation) -> server.close(continuation));
        } finally {
          bridge.clearManifest();
          BuildersKt.runBlocking(EmptyCoroutineContext.INSTANCE,
              (scope, continuation) -> holder.unload(continuation));
        }
      }
    }
  }
}
