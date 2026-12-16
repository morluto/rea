// The Python fixtures call this immediately before their deliberate fatal signal.
export const disableFixtureCoreDumpPython = `import ctypes

def disable_fixture_core_dump():
    PR_SET_DUMPABLE = 4
    result = ctypes.CDLL(None, use_errno=True).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
    if result != 0:
        raise OSError(ctypes.get_errno(), 'disable fixture core dump')
`;

const linuxResourceFailurePython = `import os, signal, sys

${disableFixtureCoreDumpPython}
mode = sys.argv[1]
print('resource diagnostic', end='', flush=True)
if mode == 'EFBIG':
    sys.exit(76)
selected_signal = {'SIGXCPU': signal.SIGXCPU, 'SIGXFSZ': signal.SIGXFSZ}[mode]
signal.signal(selected_signal, signal.SIG_DFL)
disable_fixture_core_dump()
os.kill(os.getpid(), selected_signal)
`;

export const linuxResourceFailureFixture = (
  failure: "EFBIG" | "SIGXCPU" | "SIGXFSZ",
) => ({
  command: "/usr/bin/python3",
  arguments: ["-c", linuxResourceFailurePython, failure],
});
