import java.io.IOException;
import java.io.OutputStream;

import ghidra.app.script.GhidraScript;

public final class ReaGhidraOwnerWatch extends GhidraScript {
    private static final int OWNER_EXITED_STATUS = 1;

    @Override
    public void run() {
        Thread watch = new Thread(ReaGhidraOwnerWatch::stopAfterOwnerExit, "rea-owner-watch");
        watch.setDaemon(true);
        watch.start();
    }

    private static void stopAfterOwnerExit() {
        try {
            System.in.transferTo(OutputStream.nullOutputStream());
        }
        catch (IOException ownerInputLost) {
        }
        ProcessHandle.current().descendants().forEach(ProcessHandle::destroyForcibly);
        Runtime.getRuntime().halt(OWNER_EXITED_STATUS);
    }
}
