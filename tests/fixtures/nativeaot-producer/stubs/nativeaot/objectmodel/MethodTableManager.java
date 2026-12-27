package nativeaot.objectmodel;
import java.util.List;
import ghidra.program.model.listing.Program;
import nativeaot.rtr.ReadyToRunDirectory;
public class MethodTableManager {
    public static boolean failAudit,failTypes;
public static MethodTableManager createForDirectory(Program p,ReadyToRunDirectory d){return new MethodTableManager();}
    public Object getObjectMT(){return this;}
    public Object getStringMT(){return this;}
    public int getMethodTableCount(){return 1;}
    public MethodTable getMethodTable(long n) {
        if (failAudit) throw new IllegalStateException("audit failure");
        return new MethodTable();
    }

    public List<MethodTable> getMethodTables() {
        return List.of(new MethodTable());
    }
}
