package nativeaot.objectmodel;

import ghidra.program.model.address.Address;
import ghidra.program.model.data.DataType;

public class MethodTable {
    public Address getAddress() {
        return new Address(1);
    }

    public DataType getMTType() {
        if (MethodTableManager.failTypes) throw new IllegalStateException("type failure");
        return new DataType();
    }

    public DataType getInstanceType() {
        return new DataType();
    }
}
