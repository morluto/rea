// Credentialed processes and Task Scheduler start outside the runner's process tree.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class HostedProbeJob : IDisposable
{
    private const uint KillOnClose = 0x2000;
    private readonly SafeFileHandle job;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits value, int size);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting value, int size, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);

    private static void Check(bool result)
    {
        if (!result) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public HostedProbeJob(string name)
    {
        job = CreateJobObject(IntPtr.Zero, name);
        int error = Marshal.GetLastWin32Error();
        if (job.IsInvalid || error == 183)
        {
            job.Dispose();
            throw new Win32Exception(error);
        }
        try
        {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = KillOnClose;
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
        }
        catch { job.Dispose(); throw; }
    }

    public void Attach(Process process)
    {
        Check(AssignProcessToJobObject(job, process.SafeHandle));
    }

    // The fixed scheduled action joins before it reads the owner's path or starts the reader.
    public static void JoinScheduledObserver(string name)
    {
        using (var observer = OpenJobObject(1, false, name))
        {
            Check(!observer.IsInvalid);
            using (var process = Process.GetCurrentProcess())
                Check(AssignProcessToJobObject(observer, process.SafeHandle));
        }
    }

    private uint ActiveProcesses()
    {
        Accounting value;
        Check(QueryInformationJobObject(job, 1, out value, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return value.ActiveProcesses;
    }

    public void StopAndConfirm()
    {
        if (ActiveProcesses() == 0) return;
        Check(TerminateJobObject(job, 1));
        var elapsed = Stopwatch.StartNew();
        while (ActiveProcesses() != 0)
        {
            if (elapsed.Elapsed >= TimeSpan.FromSeconds(10))
                throw new TimeoutException("Probe Job Object still has active processes.");
            Thread.Sleep(25);
        }
    }

    public void Dispose() { job.Dispose(); }
}
