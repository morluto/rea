//@category REA Verification

import ghidra.app.decompiler.DecompInterface;
import ghidra.app.script.GhidraScript;
import ghidra.app.script.GhidraScriptUtil;
import ghidra.program.model.address.Address;
import ghidra.program.model.data.ArrayDataType;
import ghidra.program.model.data.BooleanDataType;
import ghidra.program.model.data.CharDataType;
import ghidra.program.model.data.DataType;
import ghidra.program.model.data.DoubleComplexDataType;
import ghidra.program.model.data.FloatComplexDataType;
import ghidra.program.model.data.FloatDataType;
import ghidra.program.model.data.FunctionDefinitionDataType;
import ghidra.program.model.data.IntegerDataType;
import ghidra.program.model.data.LongDataType;
import ghidra.program.model.data.ParameterDefinition;
import ghidra.program.model.data.ParameterDefinitionImpl;
import ghidra.program.model.data.ShortDataType;
import ghidra.program.model.data.StructureDataType;
import ghidra.program.model.data.Union;
import ghidra.program.model.data.UnionDataType;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.Parameter;
import ghidra.program.model.listing.VariableStorage;
import java.io.File;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

public class ReaAppleStackArgumentProbe extends GhidraScript {
    private static final DataType INT = IntegerDataType.dataType, LONG = LongDataType.dataType,
        BOOL = BooleanDataType.dataType, SHORT = ShortDataType.dataType, CHAR = CharDataType.dataType,
        FLOAT = FloatDataType.dataType;
    private static final DataType[] FLOAT_REGISTERS = {FLOAT, FLOAT, FLOAT, FLOAT, FLOAT, FLOAT, FLOAT, FLOAT};
    private GhidraScript bridge;
    private Method apply;

    @Override
    public void run() throws Exception {
        String[] args = getScriptArgs();
        require(args.length == 1, "Expected the exact production bridge directory");
        var source = GhidraScriptUtil.findScriptByName("ReaGhidraBridge.java");
        require(source != null && new File(source.getAbsolutePath()).getCanonicalFile().equals(
            new File(args[0], "ReaGhidraBridge.java").getCanonicalFile()), "Production bridge source");
        bridge = GhidraScriptUtil.getProvider(source).getScriptInstance(source, errorWriter);
        bridge.set(getState(), getControls());
        apply = bridge.getClass().getDeclaredMethod(
            "applyFunctionSignature", Function.class, FunctionDefinitionDataType.class);
        apply.setAccessible(true);

        Address base = currentProgram.getMemory().getMinAddress();
        Function scalars = function(base, "scalars"), floats = function(base.add(0x34), "floats"),
            whole = function(base.add(0x4c), "whole"), mixed = function(base.add(0x60), "mixed"),
            calls = function(base.add(0x88), "calls");
        DataType vec3 = structure("vec3", FLOAT, FLOAT, FLOAT), pair = structure("pair", LONG, LONG),
            triple = structure("triple", INT, INT, INT);

        DataType[] scalarTypes = types(8, INT, INT, BOOL, BOOL, SHORT, LONG);
        sign(scalars, LONG, false, scalarTypes);
        stack(scalars, "0:4 4:4 8:1 9:1 10:2 16:8");
        sign(scalars, LONG, false, types(8, LONG, LONG));
        stack(scalars, "0:8 8:8");
        sign(scalars, LONG, true, types(8, INT, INT));
        stack(scalars, "0:4 8:4");
        require(!scalars.hasCustomVariableStorage(), "Variadic prototypes keep Ghidra's storage");
        sign(scalars, LONG, false, scalarTypes);
        stack(scalars, "0:4 4:4 8:1 9:1 10:2 16:8");
        sign(floats, FLOAT, false, vec3, vec3, FLOAT, vec3, FLOAT, BOOL);
        stack(floats, "0:12 12:4");
        sign(whole, LONG, false, types(7, pair, INT));
        stack(whole, "0:16 16:4");
        sign(mixed, LONG, false, types(8, CHAR, triple, CHAR, SHORT));
        stack(mixed, "0:1 8:12 24:1 26:2");
        place(calls, aligned("padded", 8, FLOAT), "0:1 8:8 16:1");
        place(calls, aligned("vector", 16, FLOAT, FLOAT, FLOAT, FLOAT), "0:1 4:16 20:1");
        DataType complexFloat = FloatComplexDataType.dataType, complexDouble = DoubleComplexDataType.dataType,
            padded = aligned("padded", 8, FLOAT), floatPair = new ArrayDataType(FLOAT, 2);
        place(calls, complexDouble, "0:1 8:16 24:1");
        place(calls, complexFloat, "0:1 4:8 12:1");
        place(calls, structure("complexFloatMember", complexFloat), "0:1 4:8 12:1");
        place(calls, structure("complexDoubleMember", complexDouble), "0:1 8:16 24:1");
        StructureDataType complexAndFloat = new StructureDataType("complexAndFloat", 0);
        complexAndFloat.add(complexFloat);
        complexAndFloat.add(FLOAT);
        place(calls, complexAndFloat, "0:1 4:12 16:1");
        place(calls, union("complexOrFloats", complexFloat, floatPair), "0:1 4:8 12:1");
        place(calls, union("paddedOrFloats", padded, floatPair), "0:1 8:8 16:1");
        place(calls, structure("paddedAndFloats", padded, floatPair), "0:1 8:16 24:1");
        place(calls, structure("paddedElement", new ArrayDataType(padded, 1)), "0:1 8:8 16:1");
        DataType shared = FLOAT;
        for (int level = 0; level < 16; level++) {
            Union union = (Union) currentProgram.getDataTypeManager().addDataType(
                new UnionDataType("shared" + level), null);
            union.add(shared);
            union.add(shared);
            shared = union;
        }
        sign(calls, LONG, false, types(8, append(FLOAT_REGISTERS, shared, shared)));
        stack(calls, "0:4 4:4");
        sign(calls, LONG, false, INT, BOOL);
        stack(calls, "");
        require(!calls.hasCustomVariableStorage(), "Register-only prototypes keep dynamic storage");

        DecompInterface decompiler = new DecompInterface();
        try {
            decompiler.openProgram(currentProgram);
            for (Function function : List.of(scalars, floats, whole, mixed, calls)) {
                String text = decompiler.decompileFunction(function, 60, monitor).getDecompiledFunction().getC();
                println("REA_APPLE_STACK " + text);
                require(!text.contains("in_stack_") && !text.contains("unaff_") && !text.contains("CONCAT"),
                    "Unresolved stack arguments in " + function.getName());
            }
            String caller = decompiler.decompileFunction(calls, 60, monitor).getDecompiledFunction().getC()
                .replaceAll("\\s", "");
            require(caller.contains(",p0,p0+1,p1,!p1,9,10);"), "Caller arguments: " + caller);
        } finally {
            decompiler.dispose();
        }
        println("REA_APPLE_STACK_ARGUMENTS_OK scalars=packed floats=packed composites=slots registers=unchanged variadic=unchanged");
    }

    private static DataType[] types(int integers, DataType... rest) {
        List<DataType> all = new ArrayList<>();
        for (int index = 0; index < integers; index++) all.add(INT);
        all.addAll(List.of(rest));
        return all.toArray(DataType[]::new);
    }

    private static DataType structure(String name, DataType... fields) {
        StructureDataType structure = new StructureDataType(name, 0);
        structure.setPackingEnabled(true);
        for (DataType field : fields) structure.add(field);
        return structure;
    }

    private static DataType aligned(String name, int alignment, DataType... fields) {
        StructureDataType structure = (StructureDataType) structure(name, fields);
        structure.setExplicitMinimumAlignment(alignment);
        return structure;
    }

    private static DataType union(String name, DataType... members) {
        UnionDataType union = new UnionDataType(name);
        union.setPackingEnabled(true);
        for (DataType member : members) union.add(member);
        return union;
    }

    private void place(Function function, DataType type, String expected) throws Exception {
        sign(function, LONG, false, types(8, append(FLOAT_REGISTERS, CHAR, type, CHAR)));
        stack(function, expected);
    }

    private static DataType[] append(DataType[] first, DataType... rest) {
        List<DataType> all = new ArrayList<>(List.of(first));
        all.addAll(List.of(rest));
        return all.toArray(DataType[]::new);
    }

    private Function function(Address entry, String name) throws Exception {
        if (getInstructionAt(entry) == null) disassemble(entry);
        Function function = createFunction(entry, name);
        require(function != null, "Created function at " + entry);
        return function;
    }

    private void sign(Function function, DataType result, boolean varargs, DataType... types) throws Exception {
        FunctionDefinitionDataType prototype = new FunctionDefinitionDataType(function.getName());
        prototype.setReturnType(result);
        ParameterDefinition[] parameters = new ParameterDefinition[types.length];
        for (int index = 0; index < types.length; index++)
            parameters[index] = new ParameterDefinitionImpl("p" + index, types[index], null);
        prototype.setArguments(parameters);
        prototype.setVarArgs(varargs);
        try {
            apply.invoke(bridge, function, prototype);
        } catch (InvocationTargetException exception) {
            throw new IllegalStateException("Signature refused for " + function.getName(), exception.getCause());
        }
    }

    private static void stack(Function function, String expected) {
        List<String> observed = new ArrayList<>();
        for (Parameter parameter : function.getParameters()) {
            VariableStorage storage = parameter.getVariableStorage();
            if (!storage.hasStackStorage()) continue;
            observed.add(storage.isStackStorage() ? storage.getStackOffset() + ":" + storage.size() : storage.toString());
        }
        require(String.join(" ", observed).equals(expected),
            function.getName() + " stack arguments: expected " + expected + ", observed " + observed);
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new IllegalStateException(message);
    }
}
