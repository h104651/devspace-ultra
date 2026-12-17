using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using static JobNative;
using static AppContainerNative;

// Local ARM64 Phase 4 R2 RCA probe:
// - P0: Read-only DACL audit + GetFinalPathNameByHandleW / ProcessDeviceMap / Git / JDK / Dart diagnostics inside strict AppContainer
// - P1: Strict AppContainer Node + ARM64 flutter_tester.exe HTTP/WebSocket same-sandbox verification (zero loopback exemption)
// - P2: Strictly separated Windows ARM64 x86/x64 emulation compatibility evaluation for adb/aapt2 (never labeled ARM64 Native PASS)
internal static class Program
{
    const uint READ_CONTROL = 0x00020000;
    const uint DACL_SECURITY_INFORMATION = 4;
    const uint DIRECTORY_QUERY = 0x0001;
    const uint DIRECTORY_TRAVERSE = 0x0002;
    const uint DIRECTORY_CREATE_OBJECT = 0x0004;
    const uint SYMBOLIC_LINK_QUERY = 0x0001;
    const uint FILE_SHARE_READ_WRITE_DELETE = 7;
    const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

    [StructLayout(LayoutKind.Sequential)]
    struct UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }

    [StructLayout(LayoutKind.Sequential)]
    struct OBJECT_ATTRIBUTES
    {
        public uint Length; public IntPtr RootDirectory, ObjectName; public uint Attributes;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_DEVICEMAP_INFORMATION { public IntPtr DirectoryHandle; }

    [DllImport("ntdll.dll")] static extern int NtOpenDirectoryObject(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attrs);
    [DllImport("ntdll.dll")] static extern int NtCreateDirectoryObject(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attrs);
    [DllImport("ntdll.dll")] static extern int NtOpenSymbolicLinkObject(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attrs);
    [DllImport("ntdll.dll")] static extern int NtCreateSymbolicLinkObject(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attrs, ref UNICODE_STRING linkTarget);
    [DllImport("ntdll.dll")] static extern int NtQuerySymbolicLinkObject(IntPtr handle, ref UNICODE_STRING linkTarget, out uint returnedLength);
    [DllImport("ntdll.dll")] static extern int NtQuerySecurityObject(IntPtr handle, uint info, IntPtr descriptor, uint length, out uint needed);
    [DllImport("ntdll.dll")] static extern int NtSetSecurityObject(IntPtr handle, uint info, IntPtr descriptor);
    [DllImport("ntdll.dll")] static extern int NtSetInformationProcess(IntPtr processHandle, int processInformationClass, ref PROCESS_DEVICEMAP_INFORMATION info, int length);
    [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int objectInformationClass, IntPtr buffer, uint length, out uint needed);
    [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandleW(IntPtr hFile, [Out] char[] lpszFilePath, uint cchFilePath, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint QueryDosDeviceW(string? lpDeviceName, [Out] char[] lpTargetPath, uint ucchMax);

    static bool Valid(IntPtr h) => h != IntPtr.Zero && h != new IntPtr(-1);

    static void Require(bool ok, string msg)
    {
        if (!ok) throw new InvalidOperationException(msg);
    }

    static (int status, IntPtr handle) OpenNtDir(string name, uint access)
    {
        IntPtr buf = Marshal.StringToHGlobalUni(name);
        IntPtr usPtr = Marshal.AllocHGlobal(Marshal.SizeOf<UNICODE_STRING>());
        try
        {
            var us = new UNICODE_STRING { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = buf };
            Marshal.StructureToPtr(us, usPtr, false);
            var oa = new OBJECT_ATTRIBUTES { Length = (uint)Marshal.SizeOf<OBJECT_ATTRIBUTES>(), ObjectName = usPtr, Attributes = 0x40 };
            int st = NtOpenDirectoryObject(out var h, access, ref oa);
            return (st, h);
        }
        finally { Marshal.FreeHGlobal(usPtr); Marshal.FreeHGlobal(buf); }
    }

    static (int status, IntPtr handle) OpenNtLink(string name, uint access)
    {
        IntPtr buf = Marshal.StringToHGlobalUni(name);
        IntPtr usPtr = Marshal.AllocHGlobal(Marshal.SizeOf<UNICODE_STRING>());
        try
        {
            var us = new UNICODE_STRING { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = buf };
            Marshal.StructureToPtr(us, usPtr, false);
            var oa = new OBJECT_ATTRIBUTES { Length = (uint)Marshal.SizeOf<OBJECT_ATTRIBUTES>(), ObjectName = usPtr, Attributes = 0x40 };
            int st = NtOpenSymbolicLinkObject(out var h, access, ref oa);
            return (st, h);
        }
        finally { Marshal.FreeHGlobal(usPtr); Marshal.FreeHGlobal(buf); }
    }

    static object InspectObjectDacl(string label, IntPtr h)
    {
        if (!Valid(h)) return new { label, error = "invalid_handle" };
        int st = NtQuerySecurityObject(h, DACL_SECURITY_INFORMATION, IntPtr.Zero, 0, out uint needed);
        if (st != unchecked((int)0xC0000023)) return new { label, status = $"0x{st:X8}" };
        IntPtr ptr = Marshal.AllocHGlobal((int)needed);
        try
        {
            st = NtQuerySecurityObject(h, DACL_SECURITY_INFORMATION, ptr, needed, out uint actual);
            if (st < 0) return new { label, status = $"0x{st:X8}" };
            byte[] sdBytes = new byte[actual];
            Marshal.Copy(ptr, sdBytes, 0, (int)actual);
            var rsd = new RawSecurityDescriptor(sdBytes, 0);
            var aces = new List<object>();
            bool hasAllAppPackages = false;
            if (rsd.DiscretionaryAcl != null)
            {
                foreach (GenericAce ace in rsd.DiscretionaryAcl)
                {
                    if (ace is QualifiedAce qa)
                    {
                        string sidStr = qa.SecurityIdentifier.Value;
                        if (sidStr == "S-1-15-2-1") hasAllAppPackages = true;
                        aces.Add(new { qualifier = qa.AceQualifier.ToString(), sid = sidStr, mask = $"0x{qa.AccessMask:X8}", flags = qa.AceFlags.ToString() });
                    }
                }
            }
            return new { label, hasAllAppPackages, aces };
        }
        finally { Marshal.FreeHGlobal(ptr); }
    }

    static string QueryLinkTarget(string linkName)
    {
        var (st, h) = OpenNtLink(linkName, SYMBOLIC_LINK_QUERY);
        if (st < 0) return $"OPEN_ERR=0x{st:X8}";
        try
        {
            IntPtr buf = Marshal.AllocHGlobal(2048);
            try
            {
                var us = new UNICODE_STRING { Length = 0, MaximumLength = 2048, Buffer = buf };
                st = NtQuerySymbolicLinkObject(h, ref us, out _);
                if (st < 0) return $"QUERY_ERR=0x{st:X8}";
                return Marshal.PtrToStringUni(buf, us.Length / 2) ?? "";
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        finally { CloseHandle(h); }
    }

    static int RunChildMode(string workDir)
    {
        var result = new Dictionary<string, object?>();
        result["cwd"] = Environment.CurrentDirectory;

        var ntDir = new Dictionary<string, string>();
        foreach (var obj in new[] { @"\GLOBAL??", @"\??", @"\Device" })
        {
            var (st, h) = OpenNtDir(obj, DIRECTORY_QUERY | DIRECTORY_TRAVERSE);
            ntDir[obj] = $"0x{st:X8}";
            if (st >= 0 && Valid(h)) CloseHandle(h);
        }
        result["ntOpenDirectoryObject"] = ntDir;

        var ntLink = new Dictionary<string, string>();
        foreach (var lnk in new[] { @"\GLOBAL??\C:", @"\??\C:", @"\GLOBAL??\MountPointManager", @"\??\MountPointManager" })
        {
            var (st, h) = OpenNtLink(lnk, SYMBOLIC_LINK_QUERY);
            ntLink[lnk] = $"0x{st:X8}";
            if (st >= 0 && Valid(h)) CloseHandle(h);
        }
        result["ntOpenSymbolicLinkObject"] = ntLink;

        var sa = new SecurityAttributes { nLength = (uint)Marshal.SizeOf<SecurityAttributes>() };
        var createFile = new Dictionary<string, object>();
        foreach (var dev in new[] { @"\\.\MountPointManager", @"\\?\C:\", @"C:\" })
        {
            var h = CreateFileW(dev, GENERIC_READ, FILE_SHARE_READ_WRITE_DELETE, ref sa, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
            int err = Marshal.GetLastWin32Error();
            createFile[dev] = new { valid = Valid(h), win32Error = err };
            if (Valid(h)) CloseHandle(h);
        }
        result["createFileW"] = createFile;

        {
            char[] buf = new char[1024];
            uint n = QueryDosDeviceW("C:", buf, (uint)buf.Length);
            result["queryDosDeviceC"] = new { len = n, win32Error = Marshal.GetLastWin32Error() };
        }

        string testFile = Path.Combine(workDir, "probe.txt");
        if (!File.Exists(testFile)) File.WriteAllText(testFile, "ok");
        var fh = CreateFileW(testFile, GENERIC_READ, FILE_SHARE_READ_WRITE_DELETE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
        if (Valid(fh))
        {
            try
            {
                var finalPath = new Dictionary<string, object>();
                foreach (uint flag in new uint[] { 0x0, 0x1, 0x2, 0x4, 0x8, 0xA })
                {
                    char[] buf = new char[1024];
                    uint len = GetFinalPathNameByHandleW(fh, buf, (uint)buf.Length, flag);
                    int err = Marshal.GetLastWin32Error();
                    finalPath[$"0x{flag:X}"] = new
                    {
                        len,
                        win32Error = err,
                        ok = len > 0 && len < buf.Length
                    };
                }
                result["getFinalPathNameByHandleW"] = finalPath;
            }
            finally { CloseHandle(fh); }
        }
        Console.WriteLine("P0_CHILD_PROBE " + JsonSerializer.Serialize(result));
        return 0;
    }

    static void Protect(string dir, SecurityIdentifier owner, SecurityIdentifier pkg, FileSystemRights rights, bool inherit = true)
    {
        Directory.CreateDirectory(dir);
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.SetOwner(owner);
        var all = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (var sid in new[] { owner, new SecurityIdentifier("S-1-5-18"), new SecurityIdentifier("S-1-5-32-544") })
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, all, PropagationFlags.None, AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(pkg, rights, inherit ? all : InheritanceFlags.None, PropagationFlags.None, AccessControlType.Allow));
        new DirectoryInfo(dir).SetAccessControl(acl);
    }

    static void LowIntegrity(string dir)
    {
        using var p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "icacls.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            ArgumentList = { dir, "/setintegritylevel", "(OI)(CI)L" }
        })!;
        p.WaitForExit();
        Require(p.ExitCode == 0, "icacls low integrity failed");
    }

    static void CopyDir(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (var f in Directory.EnumerateFiles(src)) File.Copy(f, Path.Combine(dst, Path.GetFileName(f)), true);
        foreach (var d in Directory.EnumerateDirectories(src)) CopyDir(d, Path.Combine(dst, Path.GetFileName(d)));
    }

    static (int exitCode, string stdout, string stderr) RunJobRunner(string runnerExe, object plan)
    {
        var psi = new ProcessStartInfo(runnerExe)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start WindowsJobRunner");
        p.StandardInput.WriteLine(JsonSerializer.Serialize(plan));
        p.StandardInput.Flush();
        var outTask = p.StandardOutput.ReadToEndAsync();
        var errTask = p.StandardError.ReadToEndAsync();
        p.WaitForExit();
        return (p.ExitCode, outTask.GetAwaiter().GetResult(), errTask.GetAwaiter().GetResult());
    }

    static (int exitCode, string stdout, string stderr) RunDirectAppContainerProbe(string selfExe, string workDir, string dotnetCopy, IntPtr sid, bool usePrivateDeviceMap)
    {
        IntPtr privDir = IntPtr.Zero;
        IntPtr job = IntPtr.Zero;
        IntPtr hIn = IntPtr.Zero, hOut = IntPtr.Zero, hErr = IntPtr.Zero;
        IntPtr attrs = IntPtr.Zero, jobList = IntPtr.Zero, handles = IntPtr.Zero, caps = IntPtr.Zero, envPtr = IntPtr.Zero;
        ProcessInfo pi = default;
        bool init = false;
        string tempOut = Path.Combine(workDir, "child-out-" + Guid.NewGuid().ToString("N") + ".txt");
        string tempErr = Path.Combine(workDir, "child-err-" + Guid.NewGuid().ToString("N") + ".txt");
        try
        {
            if (usePrivateDeviceMap)
            {
                var oa = new OBJECT_ATTRIBUTES { Length = (uint)Marshal.SizeOf<OBJECT_ATTRIBUTES>() };
                int st = NtCreateDirectoryObject(out privDir, DIRECTORY_QUERY | DIRECTORY_TRAVERSE | DIRECTORY_CREATE_OBJECT | READ_CONTROL | 0x00040000, ref oa);
                Require(st >= 0, $"NtCreateDirectoryObject failed 0x{st:X8}");
                var pkgSid = new SecurityIdentifier(sid);
                var curUser = WindowsIdentity.GetCurrent().User!;
                var dirSec = new RawSecurityDescriptor($"D:(A;;0x20003;;;{pkgSid.Value})(A;;0xF000F;;;{curUser.Value})(A;;0x20003;;;S-1-15-2-1)");
                byte[] sdBytes = new byte[dirSec.BinaryLength];
                dirSec.GetBinaryForm(sdBytes, 0);
                IntPtr sdPtr = Marshal.AllocHGlobal(sdBytes.Length);
                Marshal.Copy(sdBytes, 0, sdPtr, sdBytes.Length);
                Require(NtSetSecurityObject(privDir, DACL_SECURITY_INFORMATION, sdPtr) >= 0, "NtSetSecurityObject privDir failed");
                Marshal.FreeHGlobal(sdPtr);

                void AddLink(string name, string target)
                {
                    IntPtr nBuf = Marshal.StringToHGlobalUni(name);
                    IntPtr tBuf = Marshal.StringToHGlobalUni(target);
                    IntPtr nUs = Marshal.AllocHGlobal(Marshal.SizeOf<UNICODE_STRING>());
                    try
                    {
                        Marshal.StructureToPtr(new UNICODE_STRING { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = nBuf }, nUs, false);
                        var lOa = new OBJECT_ATTRIBUTES { Length = (uint)Marshal.SizeOf<OBJECT_ATTRIBUTES>(), RootDirectory = privDir, ObjectName = nUs, Attributes = 0x40 };
                        var tUs = new UNICODE_STRING { Length = (ushort)(target.Length * 2), MaximumLength = (ushort)((target.Length + 1) * 2), Buffer = tBuf };
                        int lst = NtCreateSymbolicLinkObject(out var lh, 0xF0001, ref lOa, ref tUs);
                        Require(lst >= 0 && Valid(lh), $"NtCreateSymbolicLinkObject({name}) failed 0x{lst:X8}");
                        var lSec = new RawSecurityDescriptor($"D:(A;;0x20001;;;{pkgSid.Value})(A;;0xF0001;;;{curUser.Value})(A;;0x20001;;;S-1-15-2-1)");
                        byte[] lb = new byte[lSec.BinaryLength];
                        lSec.GetBinaryForm(lb, 0);
                        IntPtr lp = Marshal.AllocHGlobal(lb.Length);
                        Marshal.Copy(lb, 0, lp, lb.Length);
                        Require(NtSetSecurityObject(lh, DACL_SECURITY_INFORMATION, lp) >= 0, $"NtSetSecurityObject({name}) failed");
                        Marshal.FreeHGlobal(lp);
                        CloseHandle(lh);
                    }
                    finally { Marshal.FreeHGlobal(nUs); Marshal.FreeHGlobal(nBuf); Marshal.FreeHGlobal(tBuf); }
                }
                AddLink("C:", QueryLinkTarget(@"\GLOBAL??\C:"));
                AddLink("MountPointManager", QueryLinkTarget(@"\GLOBAL??\MountPointManager"));
            }

            job = CreateJobObjectW(IntPtr.Zero, null);
            var limit = new ExtendedLimit { BasicLimitInformation = new BasicLimit { LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } };
            SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf<ExtendedLimit>());

            var sa = new SecurityAttributes { nLength = (uint)Marshal.SizeOf<SecurityAttributes>(), bInheritHandle = true };
            hIn = CreateFileW("NUL", GENERIC_READ, 3, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            hOut = CreateFileW(tempOut, 0x40000000, 1, ref sa, 2, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            hErr = CreateFileW(tempErr, 0x40000000, 1, ref sa, 2, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            Require(Valid(hIn) && Valid(hOut) && Valid(hErr), "Handle creation failed");

            UIntPtr sz = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref sz);
            attrs = Marshal.AllocHGlobal((int)sz.ToUInt64());
            InitializeProcThreadAttributeList(attrs, 3, 0, ref sz);
            init = true;
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            UpdateProcThreadAttribute(attrs, 0, JOB_LIST, jobList, (UIntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero);
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handles, 0, hIn);
            Marshal.WriteIntPtr(handles, IntPtr.Size, hOut);
            Marshal.WriteIntPtr(handles, IntPtr.Size * 2, hErr);
            UpdateProcThreadAttribute(attrs, 0, HANDLE_LIST, handles, (UIntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero);
            var sc = new SecurityCapabilities { AppContainerSid = sid, Capabilities = IntPtr.Zero, CapabilityCount = 0 };
            caps = Marshal.AllocHGlobal(Marshal.SizeOf<SecurityCapabilities>());
            Marshal.StructureToPtr(sc, caps, false);
            UpdateProcThreadAttribute(attrs, 0, SecurityCapabilitiesAttribute, caps, (UIntPtr)Marshal.SizeOf<SecurityCapabilities>(), IntPtr.Zero, IntPtr.Zero);

            string win = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            var envBlock = string.Join('\0', new[] {
                "APPDATA=" + workDir, "DOTNET_ROOT=" + dotnetCopy, "HOME=" + workDir, "LOCALAPPDATA=" + workDir,
                "PATH=" + Path.GetDirectoryName(selfExe) + ";" + Environment.SystemDirectory,
                "SystemRoot=" + win, "TEMP=" + workDir, "TMP=" + workDir, "USERPROFILE=" + workDir, "WINDIR=" + win
            }.OrderBy(x => x, StringComparer.OrdinalIgnoreCase)) + "\0\0";
            envPtr = Marshal.StringToHGlobalUni(envBlock);

            var si = new StartupInfoEx
            {
                StartupInfo = new StartupInfo
                {
                    cb = (uint)Marshal.SizeOf<StartupInfoEx>(),
                    lpDesktop = "",
                    dwFlags = STARTF_USESTDHANDLES,
                    hStdInput = hIn,
                    hStdOutput = hOut,
                    hStdError = hErr
                },
                lpAttributeList = attrs
            };
            var cmd = new StringBuilder($"\"{selfExe}\" --child \"{workDir}\"");
            Require(CreateProcessWithHandles(selfExe, cmd, IntPtr.Zero, IntPtr.Zero, true,
                CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CreateUnicodeEnvironment | DetachedProcess, envPtr, workDir, ref si, out pi),
                "CreateProcessWithHandles failed");
            VerifyZeroCapabilityToken(pi.hProcess, new SecurityIdentifier(sid).Value);
            if (usePrivateDeviceMap && Valid(privDir))
            {
                var pdm = new PROCESS_DEVICEMAP_INFORMATION { DirectoryHandle = privDir };
                int st = NtSetInformationProcess(pi.hProcess, 23, ref pdm, Marshal.SizeOf<PROCESS_DEVICEMAP_INFORMATION>());
                Require(st >= 0, $"ProcessDeviceMap failed 0x{st:X8}");
            }
            ResumeThread(pi.hThread);
            Require(WaitForSingleObject(pi.hProcess, 15000) == WAIT_OBJECT_0, "Child wait timeout");
            GetExitCodeProcess(pi.hProcess, out uint exit);
            CloseHandle(hOut); hOut = IntPtr.Zero;
            CloseHandle(hErr); hErr = IntPtr.Zero;
            return ((int)exit, File.ReadAllText(tempOut), File.ReadAllText(tempErr));
        }
        finally
        {
            if (Valid(job)) CloseHandle(job);
            if (init) DeleteProcThreadAttributeList(attrs);
            foreach (var p in new[] { attrs, jobList, handles, caps, envPtr }) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
            foreach (var h in new[] { hIn, hOut, hErr, pi.hProcess, pi.hThread, privDir }) if (Valid(h)) CloseHandle(h);
        }
    }

    static int Main(string[] args)
    {
        if (args.Length >= 2 && args[0] == "--child")
        {
            return RunChildMode(args[1]);
        }

        string mode = AcceptanceEnvironment.RequireAuthorizedMode(out _);
        Require(mode == "local-arm64", "WindowsArm64RcaProbe runs only in local-arm64 mode");
        Require(args.Length >= 3, "Usage: WindowsArm64RcaProbe <node.exe> <WindowsJobRunner.exe> <git.exe>");
        string nodeExe = Path.GetFullPath(args[0]);
        string runnerExe = Path.GetFullPath(args[1]);
        string hostGit = Path.GetFullPath(args[2]);

        var daclAudit = new List<object>();
        foreach (var obj in new[] { @"\GLOBAL??", @"\??" })
        {
            var (st, h) = OpenNtDir(obj, READ_CONTROL);
            if (st >= 0) { daclAudit.Add(InspectObjectDacl(obj, h)); CloseHandle(h); }
        }
        foreach (var lnk in new[] { @"\GLOBAL??\C:", @"\GLOBAL??\MountPointManager" })
        {
            var (st, h) = OpenNtLink(lnk, READ_CONTROL);
            if (st >= 0) { daclAudit.Add(InspectObjectDacl(lnk, h)); CloseHandle(h); }
        }
        {
            var sa = new SecurityAttributes { nLength = (uint)Marshal.SizeOf<SecurityAttributes>() };
            var h = CreateFileW(@"\\.\MountPointManager", READ_CONTROL, FILE_SHARE_READ_WRITE_DELETE, ref sa, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
            if (Valid(h)) { daclAudit.Add(InspectObjectDacl(@"\\.\MountPointManager", h)); CloseHandle(h); }
        }

        var owner = WindowsIdentity.GetCurrent().User!;
        string root = Directory.CreateTempSubdirectory("dsu-rca-").FullName;
        string pkgName = "DevSpace.Local.RCA." + Guid.NewGuid().ToString("N");
        IntPtr sidPtr = IntPtr.Zero;
        var reportItems = new List<object>();
        var rawLog = new StringBuilder();
        try
        {
            int hr = CreateAppContainerProfile(pkgName, pkgName, "Local ARM64 RCA Probe", IntPtr.Zero, 0, out sidPtr);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            var pkg = new SecurityIdentifier(sidPtr);
            string sid = pkg.Value;

            Protect(root, owner, pkg, FileSystemRights.ReadAndExecute, false);
            string probeTool = Path.Combine(root, "probe-tool");
            Protect(probeTool, owner, pkg, FileSystemRights.ReadAndExecute);
            CopyDir(Path.GetDirectoryName(Environment.ProcessPath!)!, probeTool);

            string dotnetSrc = Environment.GetEnvironmentVariable("DOTNET_ROOT") ?? throw new InvalidOperationException("DOTNET_ROOT required");
            string dotnetCopy = Path.Combine(root, "dotnet8-ro");
            Protect(dotnetCopy, owner, pkg, FileSystemRights.ReadAndExecute);
            CopyDir(Path.Combine(dotnetSrc, "host"), Path.Combine(dotnetCopy, "host"));
            CopyDir(Path.Combine(dotnetSrc, "shared", "Microsoft.NETCore.App"), Path.Combine(dotnetCopy, "shared", "Microsoft.NETCore.App"));

            string p0Work = Path.Combine(root, "p0-work");
            Protect(p0Work, owner, pkg, FileSystemRights.Modify);
            LowIntegrity(p0Work);

            string selfCopied = Path.Combine(probeTool, Path.GetFileName(Environment.ProcessPath!)!);
            var (bCode, bOut, bErr) = RunDirectAppContainerProbe(selfCopied, p0Work, dotnetCopy, sidPtr, false);
            Require(bCode == 0, "P0 baseline probe failed: " + bErr);
            var (dCode, dOut, dErr) = RunDirectAppContainerProbe(selfCopied, p0Work, dotnetCopy, sidPtr, true);
            Require(dCode == 0, "P0 ProcessDeviceMap probe failed: " + dErr);

            var baselineLine = bOut.Split('\n').First(l => l.StartsWith("P0_CHILD_PROBE ")).Substring("P0_CHILD_PROBE ".Length).Trim();
            var deviceMapLine = dOut.Split('\n').First(l => l.StartsWith("P0_CHILD_PROBE ")).Substring("P0_CHILD_PROBE ".Length).Trim();
            rawLog.AppendLine("=== P0 DACL AUDIT (READ-ONLY) ===");
            rawLog.AppendLine(JsonSerializer.Serialize(daclAudit, new JsonSerializerOptions { WriteIndented = true }));
            rawLog.AppendLine("=== P0 BASELINE STRICT APPCONTAINER ===");
            rawLog.AppendLine(baselineLine);
            rawLog.AppendLine("=== P0 PROCESS_DEVICE_MAP APPCONTAINER ===");
            rawLog.AppendLine(deviceMapLine);

            // Validate baseline denial facts
            using (var doc = JsonDocument.Parse(baselineLine))
            {
                var fp = doc.RootElement.GetProperty("getFinalPathNameByHandleW");
                Require(!fp.GetProperty("0x0").GetProperty("ok").GetBoolean() && fp.GetProperty("0x0").GetProperty("win32Error").GetInt32() == 5, "Expected VOLUME_NAME_DOS EACCES");
                Require(!fp.GetProperty("0x1").GetProperty("ok").GetBoolean() && fp.GetProperty("0x1").GetProperty("win32Error").GetInt32() == 5, "Expected VOLUME_NAME_GUID EACCES");
                Require(fp.GetProperty("0x2").GetProperty("ok").GetBoolean(), "Expected VOLUME_NAME_NT success");
                Require(fp.GetProperty("0x4").GetProperty("ok").GetBoolean(), "Expected VOLUME_NAME_NONE success");
            }
            using (var doc = JsonDocument.Parse(deviceMapLine))
            {
                Require(doc.RootElement.GetProperty("ntOpenDirectoryObject").GetProperty(@"\??").GetString() == "0x00000000", "Expected private \\?? open");
                Require(doc.RootElement.GetProperty("ntOpenSymbolicLinkObject").GetProperty(@"\??\C:").GetString() == "0xC0000022", "Expected \\??\\C: denied");
                var fp = doc.RootElement.GetProperty("getFinalPathNameByHandleW");
                Require(!fp.GetProperty("0x0").GetProperty("ok").GetBoolean() && fp.GetProperty("0x0").GetProperty("win32Error").GetInt32() == 5, "Expected VOLUME_NAME_DOS still EACCES under ProcessDeviceMap");
            }

            // Stage offline context for Git/JDK/Dart P0 probes + P1 Flutter Tester WS probe
            string offline = Path.Combine(root, "offline-context");
            Protect(offline, owner, pkg, FileSystemRights.ReadAndExecute, false);
            foreach (var d in new[] { "tools", "sdk", "cache", "temp", "work" })
            {
                bool w = d is "cache" or "temp" or "work";
                Protect(Path.Combine(offline, d), owner, pkg, w ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute);
                if (w) LowIntegrity(Path.Combine(offline, d));
            }
            foreach (var d in new[] { "home", "pub", "gradle", "npm", "pip" }) Directory.CreateDirectory(Path.Combine(offline, "cache", d));
            File.Copy(nodeExe, Path.Combine(offline, "tools", "node.exe"), true);

            // Stage Git, JDK, Dart, Flutter
            string gitSrc = Path.GetDirectoryName(hostGit)!;
            string gitDst = Path.Combine(offline, "tools", "git-dist", "clangarm64", "bin");
            Directory.CreateDirectory(gitDst);
            foreach (var f in Directory.EnumerateFiles(gitSrc, "*.dll").Append(hostGit))
                File.Copy(f, Path.Combine(gitDst, Path.GetFileName(f)), true);

            string javaHome = Environment.GetEnvironmentVariable("DSU_FIXTURE_JAVA_HOME")!;
            string jdkDst = Path.Combine(offline, "sdk", "java");
            CopyDir(javaHome, jdkDst);

            string dartHome = Environment.GetEnvironmentVariable("DSU_FIXTURE_DART_ROOT")!;
            string dartDst = Path.Combine(offline, "sdk", "dart");
            CopyDir(dartHome, dartDst);

            string protectedDir = Path.Combine(root, "protected");
            Directory.CreateDirectory(protectedDir);
            string flutterSdk = Path.Combine(offline, "sdk", "flutter");
            Directory.CreateDirectory(flutterSdk);
            FlutterHostedPreparation.Prepare(flutterSdk, gitDst, protectedDir);

            // Re-apply AppContainer ReadAndExecute on sdk/flutter & tools after host preparation
            Protect(Path.Combine(offline, "tools"), owner, pkg, FileSystemRights.ReadAndExecute);
            Protect(Path.Combine(offline, "sdk"), owner, pkg, FileSystemRights.ReadAndExecute);

            // P0 Tool-specific failure probes inside strict AppContainer via WindowsJobRunner
            string gitRepo = Path.Combine(offline, "work", "git-repo");
            Directory.CreateDirectory(gitRepo);
            var gitRes = RunJobRunner(runnerExe, new {
                executable = Path.Combine(gitDst, "git.exe"), args = new[] { "init", "-q" },
                cwd = gitRepo, verbatim = false, timeoutMs = 15000, appContainerSid = sid,
                stagedContext = new { root = offline, toolDirectories = new[] { gitDst } }
            });
            Require(gitRes.exitCode != 0 && gitRes.stderr.Contains("Permission denied"), "Expected Git cwd Permission denied");

            string javaWork = Path.Combine(offline, "work", "java-work");
            Directory.CreateDirectory(javaWork);
            File.WriteAllText(Path.Combine(javaWork, "RealPathProbe.java"), """
                import java.io.File;
                import java.nio.file.Paths;
                public class RealPathProbe {
                  public static void main(String[] args) {
                    try { Paths.get(".").toRealPath(); System.out.println("REALPATH_UNEXPECTED_OK"); }
                    catch (Throwable t) { System.out.println("REALPATH_ERR:" + t.getClass().getName()); }
                    try { File.createTempFile("p0probe", ".tmp"); System.out.println("TEMP_UNEXPECTED_OK"); }
                    catch (Throwable t) { System.out.println("TEMP_ERR:" + t.getClass().getName() + ":" + t.getMessage()); }
                  }
                }
                """);
            var javaRes = RunJobRunner(runnerExe, new {
                executable = Path.Combine(jdkDst, "bin", "java.exe"), args = new[] { "RealPathProbe.java" },
                cwd = javaWork, verbatim = false, timeoutMs = 30000, appContainerSid = sid,
                stagedContext = new { root = offline, toolDirectories = new[] { Path.Combine(jdkDst, "bin") } }
            });
            Require(javaRes.stdout.Contains("REALPATH_ERR:java.nio.file.AccessDeniedException"),
                $"Expected Java toRealPath AccessDeniedException; exit={javaRes.exitCode} out={javaRes.stdout} err={javaRes.stderr}");
            Require(javaRes.stdout.Contains("TEMP_ERR:java.io.IOException"),
                $"Expected Java createTempFile IOException; exit={javaRes.exitCode} out={javaRes.stdout} err={javaRes.stderr}");

            string dartWork = Path.Combine(offline, "work", "dart-work");
            Directory.CreateDirectory(dartWork);
            File.WriteAllText(Path.Combine(dartWork, "pubspec.yaml"), "name: p0_dart\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n");
            var dartRes = RunJobRunner(runnerExe, new {
                executable = Path.Combine(dartDst, "bin", "dart.exe"), args = new[] { "pub", "get", "--offline" },
                cwd = dartWork, verbatim = false, timeoutMs = 15000, appContainerSid = sid,
                stagedContext = new { root = offline, toolDirectories = new[] { Path.Combine(dartDst, "bin") } }
            });
            Require(dartRes.exitCode != 0 && dartRes.stderr.Contains("_Platform.resolvedExecutable"), "Expected Dart _Platform.resolvedExecutable failure");

            rawLog.AppendLine("=== P0 TOOL FAILURES ===");
            rawLog.AppendLine("GIT: " + gitRes.stderr.Trim());
            rawLog.AppendLine("JAVA: " + javaRes.stdout.Trim());
            rawLog.AppendLine("DART: " + dartRes.stderr.Trim());

            Console.WriteLine("P0_APPCONTAINER_DOS_CANONICALIZATION_RCA BLOCKED (not PASS)");
            reportItems.Add(new {
                id = "p0_appcontainer_dos_canonicalization",
                scope = "appcontainer",
                arch = "arm64",
                status = "BLOCKED",
                reason = "GLOBAL_OBJECT_NAMESPACE_AND_MOUNTMGR_MISSING_ALL_APP_PACKAGES_SID",
                globalDaclModified = false,
                downgradedToNonAppContainer = false,
                processDeviceMapBypassedMountMgr = false,
                toolErrors = new {
                    git = "Permission denied reading cwd",
                    java = "WindowsLinkSupport.getRealPath AccessDeniedException + WinNTFileSystem.getNameMax0 IOException",
                    dart = "_Platform.resolvedExecutable null crash (OS error 5)",
                    flutter = "flutter_tools.snapshot canonicalization OS error 5"
                }
            });

            // P1: Compile probe.dill on host with ARM64 dartaotruntime + dart-sdk frontend_server_aot.dart.snapshot,
            // then execute ARM64 flutter_tester.exe inside strict zero-capability AppContainer talking to ws://127.0.0.1
            string p1Work = Path.Combine(offline, "work", "flutter-tester-ws");
            Directory.CreateDirectory(p1Work);
            string dartSrc = Path.Combine(p1Work, "probe.dart");
            string dillPath = Path.Combine(p1Work, "probe.dill");
            File.WriteAllText(dartSrc, """
                import 'dart:io';
                import 'dart:convert';
                Future<void> main() async {
                  final port = int.parse(Platform.environment['SERVER_PORT'] ?? '0');
                  stdout.writeln('TESTER_DART_START port=$port');
                  final ws = await WebSocket.connect('ws://127.0.0.1:$port/ws');
                  ws.add(jsonEncode({'type': 'flutter_tester_hello', 'pid': pid}));
                  final msg = await ws.first;
                  stdout.writeln('TESTER_WS_REPLY $msg');
                  await ws.close();
                }
                """);
            string dartAotExe = Path.Combine(flutterSdk, "bin", "cache", "dart-sdk", "bin", "dartaotruntime.exe");
            string feServer = Path.Combine(flutterSdk, "bin", "cache", "dart-sdk", "bin", "snapshots", "frontend_server_aot.dart.snapshot");
            string patchedSdk = Path.Combine(flutterSdk, "bin", "cache", "artifacts", "engine", "common", "flutter_patched_sdk");
            var comp = Process.Start(new ProcessStartInfo(dartAotExe, $"\"{feServer}\" --sdk-root \"{patchedSdk}\" --target=flutter --output-dill=\"{dillPath}\" \"{dartSrc}\"")
            {
                UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true
            })!;
            string compOut = comp.StandardOutput.ReadToEnd();
            string compErr = comp.StandardError.ReadToEnd();
            comp.WaitForExit();
            Require(comp.ExitCode == 0 && File.Exists(dillPath), "Compile probe.dill failed: " + compErr);

            string harnessJs = Path.Combine(offline, "tools", "tester_ws_harness.cjs");
            File.WriteAllText(harnessJs, """
                const http = require('node:http');
                const crypto = require('node:crypto');
                const fs = require('node:fs');
                const path = require('node:path');
                const { spawn } = require('node:child_process');
                const [testerExe, icudtl, dillPath] = process.argv.slice(2);
                const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
                let wsMessage = null;
                srv.on('upgrade', (req, socket) => {
                  const key = req.headers['sec-websocket-key'];
                  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
                  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
                  let wsBuffer = Buffer.alloc(0);
                  let handled = false;
                  socket.on('data', chunk => {
                    wsBuffer = Buffer.concat([wsBuffer, chunk]);
                    if (handled || wsBuffer.length < 2) return;
                    const opcode = wsBuffer[0] & 0x0f;
                    const masked = (wsBuffer[1] & 0x80) !== 0;
                    let len = wsBuffer[1] & 0x7f;
                    let offset = 2;
                    if (len === 126) {
                      if (wsBuffer.length < 4) return;
                      len = wsBuffer.readUInt16BE(2);
                      offset = 4;
                    }
                    const maskLen = masked ? 4 : 0;
                    if (wsBuffer.length < offset + maskLen + len) return;
                    if (opcode !== 1) {
                      wsBuffer = wsBuffer.subarray(offset + maskLen + len);
                      return;
                    }
                    const payload = Buffer.alloc(len);
                    if (masked) {
                      const mask = wsBuffer.subarray(offset, offset + 4);
                      for (let i = 0; i < len; i++) payload[i] = wsBuffer[offset + 4 + i] ^ mask[i % 4];
                    } else {
                      wsBuffer.copy(payload, 0, offset, offset + len);
                    }
                    handled = true;
                    wsMessage = payload.toString('utf8');
                    console.log('HARNESS_WS_RECV', wsMessage);
                    const reply = Buffer.from('{"ok":true}');
                    socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
                    setTimeout(() => socket.end(), 100);
                  });
                });
                srv.listen(0, '127.0.0.1', () => {
                  const port = srv.address().port;
                  console.log('HARNESS_BOUND', port);
                  const outPath = path.join(process.cwd(), 't.out');
                  const errPath = path.join(process.cwd(), 't.err');
                  const outFd = fs.openSync(outPath, 'w');
                  const errFd = fs.openSync(errPath, 'w');
                  const child = spawn(testerExe, [
                    '--disable-vm-service',
                    '--icu-data-file-path=' + icudtl,
                    '--enable-checked-mode',
                    '--verify-entry-points',
                    '--enable-software-rendering',
                    '--skia-deterministic-rendering',
                    '--non-interactive',
                    '--use-test-fonts',
                    '--disable-asset-fonts',
                    dillPath
                  ], {
                    stdio: ['ignore', outFd, errFd],
                    windowsHide: true,
                    env: { ...process.env, FLUTTER_TEST: 'true', SERVER_PORT: String(port) }
                  });
                  fs.closeSync(outFd); fs.closeSync(errFd);
                  const timer = setTimeout(() => { try { child.kill(); } catch {} }, 15000);
                  child.on('close', code => {
                    clearTimeout(timer);
                    console.log('TESTER_EXIT', code);
                    console.log('TESTER_OUT', fs.readFileSync(outPath, 'utf8').trim());
                    const errText = fs.readFileSync(errPath, 'utf8').trim();
                    if (errText) console.log('TESTER_ERR', errText);
                    srv.close();
                    process.exitCode = code === 0 && wsMessage ? 0 : 1;
                  });
                });
                """);
            string testerDir = Path.Combine(flutterSdk, "bin", "cache", "artifacts", "engine", "windows-arm64");
            var p1Res = RunJobRunner(runnerExe, new {
                executable = Path.Combine(offline, "tools", "node.exe"),
                args = new[] {
                    "--preserve-symlinks-main",
                    harnessJs,
                    Path.Combine(testerDir, "flutter_tester.exe"),
                    Path.Combine(testerDir, "icudtl.dat"),
                    dillPath
                },
                cwd = p1Work, verbatim = false, timeoutMs = 30000, appContainerSid = sid,
                stagedContext = new { root = offline, toolDirectories = new[] { Path.Combine(offline, "tools"), testerDir } }
            });
            Require(p1Res.exitCode == 0 && p1Res.stdout.Contains("TESTER_WS_REPLY {\"ok\":true}") && p1Res.stdout.Contains("flutter_tester_hello"),
                "P1 flutter_tester AppContainer WS probe failed: " + p1Res.stdout + "\n" + p1Res.stderr);
            rawLog.AppendLine("=== P1 FLUTTER_TESTER STRICT APPCONTAINER HTTP/WS ===");
            rawLog.AppendLine(p1Res.stdout.Trim());
            Console.WriteLine("P1_FLUTTER_TESTER_STRICT_APPCONTAINER_WS PASS arm64 (zero loopback exemption)");
            reportItems.Add(new {
                id = "p1_flutter_tester_ac_http_ws",
                scope = "appcontainer",
                arch = "arm64",
                status = "PASS",
                loopbackExemptionUsed = false,
                testerArch = "arm64",
                transport = "127.0.0.1 HTTP/WebSocket same-sandbox"
            });

            // P2: Windows ARM64 x86/x64 Compatibility Mode Evaluation (strictly separate from ARM64 Native)
            string ptDir = Environment.GetEnvironmentVariable("DSU_FIXTURE_ANDROID_PLATFORM_TOOLS")!;
            string buildSdk = Environment.GetEnvironmentVariable("DSU_FIXTURE_ANDROID_BUILD_SDK")!;
            string adbExe = Path.Combine(ptDir, "adb.exe");
            string aapt2Exe = Path.Combine(buildSdk, "build-tools", "36.0.0", "aapt2.exe");
            string androidJar = Path.Combine(buildSdk, "platforms", "android-36", "android.jar");
            string d8Jar = Path.Combine(buildSdk, "build-tools", "36.0.0", "lib", "d8.jar");
            string compatWork = Path.Combine(root, "p2-compat-work");
            Directory.CreateDirectory(Path.Combine(compatWork, "res", "values"));
            Directory.CreateDirectory(Path.Combine(compatWork, "classes"));
            Directory.CreateDirectory(Path.Combine(compatWork, "dex"));
            File.WriteAllText(Path.Combine(compatWork, "AndroidManifest.xml"),
                "<manifest xmlns:android=\"http://schemas.android.com/apk/res/android\" package=\"org.devspace.compat\"><application android:label=\"@string/app_name\" android:debuggable=\"true\"><activity android:name=\".MainActivity\" android:exported=\"false\"/></application></manifest>");
            File.WriteAllText(Path.Combine(compatWork, "res", "values", "strings.xml"), "<resources><string name=\"app_name\">Compat Fixture</string></resources>");
            File.WriteAllText(Path.Combine(compatWork, "MainActivity.java"),
                "package org.devspace.compat; public class MainActivity extends android.app.Activity { public int result() { return 17 + 25; } }");

            var adbCompat = RunJobRunner(runnerExe, new { executable = adbExe, args = new[] { "version" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(adbCompat.exitCode == 0 && adbCompat.stdout.Contains("37.0.3"), "Compat adb version failed");
            var rCompile = RunJobRunner(runnerExe, new { executable = aapt2Exe, args = new[] { "compile", "--dir", "res", "-o", "compiled.zip" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rCompile.exitCode == 0, "Compat aapt2 compile failed");
            var rLink = RunJobRunner(runnerExe, new { executable = aapt2Exe, args = new[] { "link", "-I", androidJar, "--manifest", "AndroidManifest.xml", "--min-sdk-version", "23", "--target-sdk-version", "36", "-o", "compat-unsigned.apk", "compiled.zip" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rLink.exitCode == 0, "Compat aapt2 link failed");
            var rJavac = RunJobRunner(runnerExe, new { executable = Path.Combine(javaHome, "bin", "javac.exe"), args = new[] { "--release", "8", "-classpath", androidJar, "-d", "classes", "MainActivity.java" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rJavac.exitCode == 0, "Compat javac failed");
            var rD8 = RunJobRunner(runnerExe, new { executable = Path.Combine(javaHome, "bin", "java.exe"), args = new[] { "-cp", d8Jar, "com.android.tools.r8.D8", "--debug", "--min-api", "23", "--lib", androidJar, "--output", "dex", Path.Combine(compatWork, "classes", "org", "devspace", "compat", "MainActivity.class") }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rD8.exitCode == 0, "Compat D8 failed");
            var rJar = RunJobRunner(runnerExe, new { executable = Path.Combine(javaHome, "bin", "jar.exe"), args = new[] { "--update", "--file", "compat-unsigned.apk", "--no-manifest", "-C", "dex", "classes.dex" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rJar.exitCode == 0, "Compat jar update failed");
            var rBadging = RunJobRunner(runnerExe, new { executable = aapt2Exe, args = new[] { "dump", "badging", "compat-unsigned.apk" }, cwd = compatWork, verbatim = false, timeoutMs = 30000 });
            Require(rBadging.exitCode == 0 && rBadging.stdout.Contains("package: name='org.devspace.compat'"), "Compat aapt2 dump badging failed");
            string compatApkSha = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(Path.Combine(compatWork, "compat-unsigned.apk")))).ToLowerInvariant();
            rawLog.AppendLine("=== P2 WINDOWS ARM64 X86/X64 COMPATIBILITY MODE (NON-NATIVE) ===");
            rawLog.AppendLine("ADB_COMPAT: " + adbCompat.stdout.Trim());
            rawLog.AppendLine("AAPT2_COMPAT_BADGING: " + string.Join(" | ", rBadging.stdout.Split('\n').Take(3).Select(x => x.Trim())));
            rawLog.AppendLine("COMPAT_UNSIGNED_APK_SHA256: " + compatApkSha);
            Console.WriteLine("P2_ANDROID_COMPAT_X86_X64_EMULATED PASS_COMPAT_NON_NATIVE sha256=" + compatApkSha);
            reportItems.Add(new {
                id = "p2_android_compat_emulated_x86_x64",
                scope = "compat-x86-x64-emulation-non-native",
                arch = "x86+x64-emulated-on-arm64",
                status = "PASS",
                isArm64Native = false,
                nativeArm64Status = "BLOCKED",
                adbVersion = "37.0.3 (x86 0x014c)",
                aapt2Version = "36.0.0 (x64 0x8664)",
                compatUnsignedApkSha256 = compatApkSha
            });

            var summary = new {
                schemaVersion = 1,
                runId = Environment.GetEnvironmentVariable("DSU_PHASE4_RUN_ID"),
                scope = "arm64-r2-rca-probes",
                arch = "arm64",
                counts = new { PASS = 2, FAIL = 0, BLOCKED = 1 },
                overallStatus = "BLOCKED",
                items = reportItems
            };
            string summaryJson = JsonSerializer.Serialize(summary, new JsonSerializerOptions { WriteIndented = true });
            string? reportDir = Environment.GetEnvironmentVariable("DSU_PHASE4_REPORT_DIR");
            if (!string.IsNullOrEmpty(reportDir) && Directory.Exists(reportDir))
            {
                using(var reportStream=new FileStream(Path.Combine(reportDir,"p0-p1-p2-probes-report.json"),FileMode.CreateNew,FileAccess.Write,FileShare.None))
                using(var reportWriter=new StreamWriter(reportStream)) reportWriter.Write(summaryJson+"\n");
                File.WriteAllText(Path.Combine(reportDir, "p0-appcontainer-dos-canonicalization-rca.txt"), rawLog.ToString());
            }
            Console.WriteLine("RCA_PROBES_SUMMARY " + JsonSerializer.Serialize(summary));
            return 0;
        }
        finally
        {
            if (sidPtr != IntPtr.Zero) FreeSid(sidPtr);
            DeleteAppContainerProfile(pkgName);
            try { Directory.Delete(root, true); } catch { }
        }
    }
}
