using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using static JobNative;
using static AppContainerNative;
using System.Security.Principal;

// Containment and pre-provisioned offline AppContainer candidate. Not installed
// by the service scripts; never a remote shell. ACL provisioning is external. The caller supplies a resolved
// locally configured launch plan on a private stdin pipe; closing it cancels.
internal static class Program
{
    sealed record OfflineContext(string Root, string[] ToolDirectories);
    sealed record Plan(string Executable, string[] Args, string Cwd, bool Verbatim, int TimeoutMs, string? AppContainerSid = null, OfflineContext? StagedContext = null);
    const int Failed = 1, Timeout = 124, Cancelled = 125, Rejected = 126, Uncertain = 127;
    static void Win(bool ok, string operation) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }
    static bool ValidHandle(IntPtr h) => h != IntPtr.Zero && h != new IntPtr(-1);
    static uint Active(IntPtr job) {
        Win(QueryInformationJobObject(job, 1, out var info, (uint)Marshal.SizeOf<BasicAccounting>(), out _), "QueryInformationJobObject");
        return info.ActiveProcesses;
    }
    static string ReadPlan() {
        var sb = new StringBuilder();
        while (sb.Length < 65536) {
            int ch = Console.In.Read();
            if (ch < 0) throw new InvalidDataException("Missing plan terminator");
            if (ch == '\n') return sb.ToString();
            sb.Append((char)ch);
        }
        throw new InvalidDataException("Plan exceeds maximum size");
    }
    static bool LocalPath(string s) => !string.IsNullOrEmpty(s) && s.Length >= 3 &&
        char.IsAsciiLetter(s[0]) && s[1] == ':' && (s[2] == '\\' || s[2] == '/') &&
        Path.IsPathFullyQualified(s) && !s.Contains('\0');
    static string DirectDirectory(string input) {
        if(!LocalPath(input) || input.IndexOfAny(new[]{';','\r','\n'})>=0 ||
           !Directory.Exists(input) || !Path.GetFullPath(input).Equals(input,StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Invalid staged context directory");
        for(DirectoryInfo? item=new DirectoryInfo(input);item!=null;item=item.Parent)
            if((item.Attributes&FileAttributes.ReparsePoint)!=0) throw new InvalidDataException("Staged context reparse point");
        return input;
    }
    static bool Within(string root,string candidate) =>
        candidate.Equals(root,StringComparison.OrdinalIgnoreCase) ||
        candidate.StartsWith(root+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase);
    static Dictionary<string,string> StagedEnvironment(Plan plan) {
        var context=plan.StagedContext ?? throw new InvalidDataException("Missing staged context");
        if(plan.AppContainerSid==null || context.ToolDirectories==null || context.ToolDirectories.Length>12)
            throw new InvalidDataException("Staged context requires offline identity");
        string root=DirectDirectory(context.Root);
        if(Path.GetPathRoot(root)==root || root.EndsWith(Path.DirectorySeparatorChar))
            throw new InvalidDataException("Staged context root denied");
        string tools=DirectDirectory(Path.Combine(root,"tools")), sdk=DirectDirectory(Path.Combine(root,"sdk")),
            cache=DirectDirectory(Path.Combine(root,"cache")), temp=DirectDirectory(Path.Combine(root,"temp")),
            work=DirectDirectory(Path.Combine(root,"work"));
        if(!Within(work,DirectDirectory(plan.Cwd))) throw new InvalidDataException("Staged context workdir denied");
        bool ProtectedToolDirectory(string candidate) => Within(tools,candidate)||Within(sdk,candidate);
        string exeDir=DirectDirectory(Path.GetDirectoryName(plan.Executable)!);
        if((File.GetAttributes(plan.Executable)&FileAttributes.ReparsePoint)!=0)
            throw new InvalidDataException("Staged executable reparse point");
        bool fixedNpmProfile = false;
        if(plan.Verbatim) {
            // ParsePlan already validates the complete fixed cmd wrapper vector.
            // Independently constrain the first quoted executable to this
            // layout, including an explicit project Gradle wrapper exception.
            string command=plan.Args[4];
            int end=command.IndexOf('"',2);
            if(end<3) throw new InvalidDataException("Invalid staged wrapper");
            string wrapper=command.Substring(2,end-2);
            string wrapperDir=DirectDirectory(Path.GetDirectoryName(wrapper)!);
            if(!File.Exists(wrapper)||(File.GetAttributes(wrapper)&FileAttributes.ReparsePoint)!=0||
               !Path.GetFullPath(wrapper).Equals(wrapper,StringComparison.OrdinalIgnoreCase)||
               (!ProtectedToolDirectory(wrapperDir)&&!(Within(work,wrapperDir)&&Path.GetFileName(wrapper).Equals("gradlew.bat",StringComparison.OrdinalIgnoreCase))))
                throw new InvalidDataException("Staged wrapper outside approved layout");
            // Only the locally staged, fixed npm profiles need this loader compatibility.
            // Never accept caller-controlled NODE_OPTIONS or grant drive-root ACL access.
            if(ProtectedToolDirectory(wrapperDir) && Path.GetFileName(wrapper).Equals("npm.cmd",StringComparison.OrdinalIgnoreCase)) {
                // cmd /s /c uses an additional outer quote pair. ParsePlan has
                // already validated the entire quoted vector; remove only the
                // final outer quote, retaining each individual argument quote.
                string tail=command.Substring(end+1,command.Length-end-2);
                fixedNpmProfile=tail==@" ""--offline"" ""--ignore-scripts"" ""test""" ||
                    tail==@" ""--offline"" ""--ignore-scripts"" ""run"" ""build""" ||
                    tail==@" ""ci"" ""--offline"" ""--ignore-scripts"" ""--no-audit"" ""--no-fund""";
                if(!fixedNpmProfile) throw new InvalidDataException("Staged npm wrapper profile denied");
            }
        } else if(!ProtectedToolDirectory(exeDir))
            throw new InvalidDataException("Staged executable outside tools or sdk");
        var directories=new List<string>();
        if(ProtectedToolDirectory(exeDir)) directories.Add(exeDir);
        foreach(string entry in context.ToolDirectories) {
            string direct=DirectDirectory(entry);
            if(!ProtectedToolDirectory(direct)) throw new InvalidDataException("Staged PATH outside tools or sdk");
            if(!directories.Contains(direct,StringComparer.OrdinalIgnoreCase)) directories.Add(direct);
        }
        directories.Add(Environment.SystemDirectory);
        string home=DirectDirectory(Path.Combine(cache,"home"));
        var env=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase) {
            ["APPDATA"]=home,["LOCALAPPDATA"]=home,["USERPROFILE"]=home,["HOME"]=home,
            ["TEMP"]=temp,["TMP"]=temp,["TMPDIR"]=temp,["PATH"]=string.Join(";",directories),
            ["GIT_CONFIG_GLOBAL"]="/dev/null",["GIT_CONFIG_NOSYSTEM"]="1",["GIT_NO_LAZY_FETCH"]="1",["GIT_OPTIONAL_LOCKS"]="0",["GIT_TERMINAL_PROMPT"]="0",
            ["SystemRoot"]=Environment.GetFolderPath(Environment.SpecialFolder.Windows),["WINDIR"]=Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            ["COMSPEC"]=Path.Combine(Environment.SystemDirectory,"cmd.exe"),
            ["PATHEXT"]=".COM;.EXE;.BAT;.CMD",
            ["PUB_CACHE"]=DirectDirectory(Path.Combine(cache,"pub")),["GRADLE_USER_HOME"]=DirectDirectory(Path.Combine(cache,"gradle")),
            ["NPM_CONFIG_CACHE"]=DirectDirectory(Path.Combine(cache,"npm")),
            ["PIP_CACHE_DIR"]=DirectDirectory(Path.Combine(cache,"pip")),
            ["CI"]="true",["FLUTTER_SUPPRESS_ANALYTICS"]="true",["DART_SUPPRESS_ANALYTICS"]="true",["NPM_CONFIG_OFFLINE"]="true",["PIP_NO_INDEX"]="1"
        };
        // The official npm.cmd launches Node for npm-prefix.js and npm-cli.js.
        // Avoid Node loader ancestor realpath probes under the restricted identity.
        // This does not change AppContainer permissions, job containment or tool paths.
        if(fixedNpmProfile) env["NODE_OPTIONS"]="--preserve-symlinks --preserve-symlinks-main";
        foreach(var pair in new[]{("java","JAVA_HOME"),("android","ANDROID_HOME"),("flutter","FLUTTER_ROOT")}) {
            string location=Path.Combine(sdk,pair.Item1);
            if(Directory.Exists(location)) env[pair.Item2]=DirectDirectory(location);
        }
        if(env.TryGetValue("ANDROID_HOME",out string? android)) env["ANDROID_SDK_ROOT"]=android;
        return env;
    }
    static Plan ParsePlan() {
        var plan = JsonSerializer.Deserialize<Plan>(ReadPlan(), new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        if (plan == null || !LocalPath(plan.Executable) || !LocalPath(plan.Cwd) ||
            !File.Exists(plan.Executable) || !Directory.Exists(plan.Cwd) ||
            !Path.GetExtension(plan.Executable).Equals(".exe", StringComparison.OrdinalIgnoreCase) ||
            plan.Args == null || plan.Args.Length > 256 || plan.Args.Any(a => a == null || a.Contains('\0')) ||
            plan.TimeoutMs < 100 || plan.TimeoutMs > 7_200_000)
            throw new InvalidDataException("Invalid resolved launch plan");
        if (plan.AppContainerSid != null) {
            if (!System.Text.RegularExpressions.Regex.IsMatch(plan.AppContainerSid, "^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$"))
                throw new InvalidDataException("Invalid package SID");
            _ = new SecurityIdentifier(plan.AppContainerSid);
        }
        if (plan.Verbatim) {
            var systemCmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            if (!Path.GetFullPath(plan.Executable).Equals(systemCmd, StringComparison.OrdinalIgnoreCase) ||
                plan.Args.Length != 5 || plan.Args[0] != "/d" || plan.Args[1] != "/s" ||
                plan.Args[2] != "/v:off" || plan.Args[3] != "/c" ||
                !System.Text.RegularExpressions.Regex.IsMatch(plan.Args[4],
                    "^\"\"[A-Za-z]:[\\\\/][A-Za-z0-9_ .()~\\\\/-]+\\.(?:cmd|bat)\"(?: \"[A-Za-z0-9_ .:\\\\/=-]+\")*\"$",
                    System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant))
                throw new InvalidDataException("Invalid fixed wrapper plan");
        }
        if(plan.StagedContext!=null) _=StagedEnvironment(plan);
        return plan;
    }
    // Windows CRT argument escaping, including trailing backslashes and quotes.
    static string Quote(string arg) {
        var sb = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') sb.Append('\\', slashes * 2 + 1);
            else sb.Append('\\', slashes);
            sb.Append(c);
            slashes = 0;
        }
        sb.Append('\\', slashes * 2);
        return sb.Append('"').ToString();
    }
    static IntPtr InheritOutput(int id) {
        var original = GetStdHandle(id);
        Win(ValidHandle(original), "GetStdHandle");
        var self = GetCurrentProcess();
        Win(DuplicateHandle(self, original, self, out var dup, 0, true, DUPLICATE_SAME_ACCESS), "DuplicateHandle");
        return dup;
    }
    static bool Drain(IntPtr job, IntPtr root) {
        var until = Stopwatch.StartNew();
        while (until.ElapsedMilliseconds < 10000) {
            if (Active(job) == 0 && WaitForSingleObject(root, 0) == WAIT_OBJECT_0) return true;
            Thread.Sleep(20);
        }
        return Active(job) == 0 && WaitForSingleObject(root, 0) == WAIT_OBJECT_0;
    }
    static int Run(Plan plan, Task<int> cancel) {
        IntPtr job = IntPtr.Zero, input = IntPtr.Zero, output = IntPtr.Zero, error = IntPtr.Zero;
        IntPtr attrs = IntPtr.Zero, handles = IntPtr.Zero, jobHandles = IntPtr.Zero;
        IntPtr packageSid = IntPtr.Zero, securityCaps = IntPtr.Zero, environment = IntPtr.Zero;
        bool attrsInitialized = false, assigned = false, resumed = false;
        ProcessInfo pi = default;
        try {
            if (cancel.IsCompleted) return Cancelled;
            job = CreateJobObjectW(IntPtr.Zero, null);
            Win(ValidHandle(job), "CreateJobObject");
            var limit = new ExtendedLimit {
                BasicLimitInformation = new BasicLimit { LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE }
            };
            Win(SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf<ExtendedLimit>()), "SetInformationJobObject");
            var sa = new SecurityAttributes { nLength = (uint)Marshal.SizeOf<SecurityAttributes>(), bInheritHandle = true };
            input = CreateFileW("NUL", GENERIC_READ, 3, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            Win(ValidHandle(input), "Open NUL");
            output = InheritOutput(-11);
            error = InheritOutput(-12);
            UIntPtr size = UIntPtr.Zero;
            int attributeCount = plan.AppContainerSid == null ? 2 : 3;
            InitializeProcThreadAttributeList(IntPtr.Zero, attributeCount, 0, ref size);
            Win(size != UIntPtr.Zero, "Attribute list size");
            attrs = Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            Win(InitializeProcThreadAttributeList(attrs, attributeCount, 0, ref size), "Initialize attribute list");
            attrsInitialized = true;
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handles, 0, input);
            Marshal.WriteIntPtr(handles, IntPtr.Size, output);
            Marshal.WriteIntPtr(handles, IntPtr.Size * 2, error);
            Win(UpdateProcThreadAttribute(attrs, 0, HANDLE_LIST, handles, (UIntPtr)(IntPtr.Size * 3),
                IntPtr.Zero, IntPtr.Zero), "Set inherited handle allowlist");
            // Windows 10+ supports creation-time job assignment. Keep the
            // attribute backing memory alive until deleting the attribute list.
            // No separate uncontained launch/assign sequence and no fallback.
            jobHandles = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobHandles, job);
            Win(UpdateProcThreadAttribute(attrs, 0, JOB_LIST, jobHandles, (UIntPtr)IntPtr.Size,
                IntPtr.Zero, IntPtr.Zero), "Set creation-time job list");
            uint flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW;
            if (plan.AppContainerSid != null) {
                var sid = new SecurityIdentifier(plan.AppContainerSid);
                var bytes = new byte[sid.BinaryLength];
                sid.GetBinaryForm(bytes, 0);
                packageSid = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, packageSid, bytes.Length);
                var caps = new SecurityCapabilities { AppContainerSid = packageSid, Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
                securityCaps = Marshal.AllocHGlobal(Marshal.SizeOf<SecurityCapabilities>());
                Marshal.StructureToPtr(caps, securityCaps, false);
                Win(UpdateProcThreadAttribute(attrs, 0, SecurityCapabilitiesAttribute, securityCaps,
                    (UIntPtr)Marshal.SizeOf<SecurityCapabilities>(), IntPtr.Zero, IntPtr.Zero), "Set offline package identity");
                // A fresh child environment: never inherit the Agent or supervisor
                // profile, credentials, global caches or arbitrary PATH entries.
                string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                string tool = Path.GetDirectoryName(plan.Executable)!;
                var block = string.Join('\0', new[] {
                    "APPDATA=" + plan.Cwd, "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
                    "GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0",
                    "HOME=" + plan.Cwd, "LOCALAPPDATA=" + plan.Cwd, "PATH=" + tool + ";" + Environment.SystemDirectory,
                    "SystemRoot=" + windows, "TEMP=" + plan.Cwd, "TMP=" + plan.Cwd, "TMPDIR=" + plan.Cwd,
                    "USERPROFILE=" + plan.Cwd, "WINDIR=" + windows
                }) + "\0\0";
                if(plan.StagedContext!=null) {
                    var staged=StagedEnvironment(plan);
                    block=string.Join("\0",staged.OrderBy(pair=>pair.Key,StringComparer.OrdinalIgnoreCase).Select(pair=>pair.Key+"="+pair.Value))+"\0\0";
                }
                environment = Marshal.StringToHGlobalUni(block);
                // CREATE_NO_WINDOW preserves headless isolation (no parent console inheritance
                // alongside lpDesktop="" and HANDLE_LIST) while retaining std handle pipes for cmd wrappers.
                flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CreateUnicodeEnvironment | CREATE_NO_WINDOW;
            }
            // The CLR host already resolved its runtime before Main. Never
            // forward the host-only runtime locator to a project process,
            // even for legacy non-AppContainer Job Object containment.
            if(plan.AppContainerSid==null) {
                foreach(string key in Environment.GetEnvironmentVariables().Keys) {
                    if(key.Equals("DOTNET_ROOT",StringComparison.OrdinalIgnoreCase) ||
                       key.StartsWith("DOTNET_ROOT_",StringComparison.OrdinalIgnoreCase) ||
                       key.Equals("DOTNET_ROOT(x86)",StringComparison.OrdinalIgnoreCase))
                        Environment.SetEnvironmentVariable(key,null,EnvironmentVariableTarget.Process);
                }
            }
            var startup = new StartupInfoEx {
                StartupInfo = new StartupInfo {
                    cb = (uint)Marshal.SizeOf<StartupInfoEx>(), dwFlags = STARTF_USESTDHANDLES,
                    lpDesktop = plan.AppContainerSid == null ? null : "",
                    hStdInput = input, hStdOutput = output, hStdError = error
                },
                lpAttributeList = attrs
            };
            var command = new StringBuilder(Quote(plan.Executable));
            foreach (var arg in plan.Args) command.Append(' ').Append(plan.Verbatim ? arg : Quote(arg));
            if (command.Length >= 32767) throw new InvalidDataException("Command line exceeds Windows limit");
            Win(CreateProcessWithHandles(plan.Executable, command, IntPtr.Zero, IntPtr.Zero, true,
                flags,
                environment, plan.Cwd, ref startup, out pi), "Create suspended runner");
            // The process was created with JOB_LIST and is still suspended.
            // Verify membership before any runner instruction is allowed.
            Win(IsProcessInJob(pi.hProcess, job, out var inJob), "Verify created process job membership");
            if (!inJob) throw new InvalidOperationException("Created runner is outside its job");
            assigned = true;
            if (plan.AppContainerSid != null) {
                VerifyZeroCapabilityToken(pi.hProcess, plan.AppContainerSid);
                Console.Error.WriteLine("NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED");
            }
            if (cancel.IsCompleted) {
                Win(TerminateJobObject(job, Cancelled), "Cancel before resume");
                return Drain(job, pi.hProcess) ? Cancelled : Uncertain;
            }
            Win(ResumeThread(pi.hThread) != WAIT_FAILED, "Resume runner");
            resumed = true;
            var elapsed = Stopwatch.StartNew();
            while (Active(job) != 0) {
                int reason = cancel.IsCompleted ? Cancelled : elapsed.ElapsedMilliseconds >= plan.TimeoutMs ? Timeout : 0;
                if (reason != 0) {
                    Win(TerminateJobObject(job, (uint)reason), "Terminate runner job");
                    return Drain(job, pi.hProcess) ? reason : Uncertain;
                }
                Thread.Sleep(20);
            }
            if (!Drain(job, pi.hProcess)) return Uncertain;
            Win(GetExitCodeProcess(pi.hProcess, out var exit), "Get runner exit");
            // Numeric native status is safe diagnostic metadata (e.g. a loader
            // failure); do not expose command arguments or environment.
            if(exit!=0) Console.Error.WriteLine("NATIVE_RUNNER_CHILD_EXIT 0x"+exit.ToString("X8"));
            return exit == 0 ? 0 : Failed;
        } catch (Exception ex) {
            // Never print command arguments or the inherited environment.
            Console.Error.WriteLine("Job runner setup/control failure: " + ex.GetType().Name);
            try {
                if (assigned) {
                    if (!TerminateJobObject(job, Rejected) || !Drain(job, pi.hProcess)) return Uncertain;
                    return resumed ? Failed : Rejected;
                }
                if (ValidHandle(pi.hProcess)) {
                    if (!TerminateProcess(pi.hProcess, Rejected) ||
                        WaitForSingleObject(pi.hProcess, 5000) != WAIT_OBJECT_0) return Uncertain;
                }
                return Rejected;
            } catch { return Uncertain; }
        } finally {
            // No breakaway flag; job close is the final OS cleanup safeguard.
            if (ValidHandle(job)) CloseHandle(job);
            if (attrsInitialized) DeleteProcThreadAttributeList(attrs);
            if (attrs != IntPtr.Zero) Marshal.FreeHGlobal(attrs);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            if (jobHandles != IntPtr.Zero) Marshal.FreeHGlobal(jobHandles);
            foreach (var mem in new[] { packageSid, securityCaps, environment })
                if (mem != IntPtr.Zero) Marshal.FreeHGlobal(mem);
            foreach (var h in new[] { input, output, error, pi.hProcess, pi.hThread })
                if (ValidHandle(h)) CloseHandle(h);
        }
    }
    static int Main(string[] args) {
        if (!OperatingSystem.IsWindows() || args.Length != 0 ||
            !Console.IsInputRedirected || !Console.IsOutputRedirected || !Console.IsErrorRedirected)
            return Rejected;
        try {
            var plan = ParsePlan();
            // No target process inherits stdin. EOF (including caller death)
            // or any additional byte is cancellation, not a second command.
            var cancel = Task.Run(() => Console.In.Read());
            return Run(plan, cancel);
        } catch (Exception ex) {
            Console.Error.WriteLine("Job runner rejected plan: " + ex.GetType().Name);
            return Rejected;
        }
    }
}
