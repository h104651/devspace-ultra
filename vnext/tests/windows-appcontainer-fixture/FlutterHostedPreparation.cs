using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

// Hosted x64/ARM64 only; all paths originate from the disposable fixture owner.
// No production installation, caller-provided URL, credentials or cache.
internal static class FlutterHostedPreparation {
    const string ArchiveHash="8ef1107d226654736755bc51b969d6bd46787ff0241650f942e774fb0ca7d0ac";
    static void Require(bool ok,string message) {
        if(!ok) throw new InvalidDataException(message);
    }
    static void Direct(string dir) {
        for(DirectoryInfo? p=new DirectoryInfo(dir);p!=null;p=p.Parent)
            Require(p.Exists&&(p.Attributes&FileAttributes.ReparsePoint)==0,"Flutter staging reparse point");
    }
    const string Engine="5a2a6a42cce67f965cf540fcecf616faca624aa1";
    const string DartVersion="3.12.2";
    static void NativePe(string file, Architecture arch) {
        var info=new FileInfo(file);
        Require(info.Exists&&(info.Attributes&FileAttributes.ReparsePoint)==0&&info.Length>=64&&info.Length<=128L*1024*1024,"Native PE file bounds");
        using var stream=File.OpenRead(file);
        using var reader=new BinaryReader(stream);
        Require(reader.ReadUInt16()==0x5a4d,"Native PE DOS signature");
        stream.Position=0x3c;
        uint offset=reader.ReadUInt32();
        Require(offset<=stream.Length-6,"Native PE header bounds");
        stream.Position=offset;
        Require(reader.ReadUInt32()==0x4550,"Native PE signature");
        Require(reader.ReadUInt16()==(arch==Architecture.Arm64?0xaa64:0x8664),"Native PE architecture mismatch; emulation prohibited");
    }
    static void Unpack(string archive,string destination,string prefix,string expectedHash,long maxArchive,long maxTotal,int maxEntries,string[]? skipExactEntries=null) {
        var info=new FileInfo(archive);
        Require(info.Exists&&(info.Attributes&FileAttributes.ReparsePoint)==0&&info.Length>0&&info.Length<=maxArchive,"Archive bounds");
        Direct(destination);
        Require(!Directory.EnumerateFileSystemEntries(destination).Any(),"Extraction destination must be empty");
        using(var input=File.OpenRead(archive)) {
            Require(Convert.ToHexString(SHA256.HashData(input)).Equals(expectedHash,StringComparison.OrdinalIgnoreCase),"Archive hash mismatch");
            input.Position=0;
            using var zip=new ZipArchive(input,ZipArchiveMode.Read);
            Require(zip.Entries.Count<=maxEntries,"Archive entry limit");
            long total=0;
            var files=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach(var entry in zip.Entries) {
                string name=entry.FullName;
                if(skipExactEntries!=null&&skipExactEntries.Contains(name,StringComparer.Ordinal)) {
                    Require(entry.Length>=0&&entry.Length<=1024*1024&&!name.Contains('/')&&!name.Contains('\\')&&!name.Contains(':')&&(entry.ExternalAttributes&0x400)==0,"Skipped entry denied");
                    continue;
                }
                Require(name.StartsWith(prefix,StringComparison.Ordinal)&&!name.Contains('\\')&&!name.Contains(':')&&name.Length<=512,"Archive path denied");
                string rel=name.Substring(prefix.Length).TrimEnd('/');
                if(rel.Length==0) continue;
                Require(rel.Split('/').All(s=>s.Length>0&&s!="."&&s!=".."&&!s.EndsWith('.')&&!s.EndsWith(' ')&&
                    !System.Text.RegularExpressions.Regex.IsMatch(s,@"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)",System.Text.RegularExpressions.RegexOptions.IgnoreCase)),"Archive traversal/device path denied");
                int unixType=(entry.ExternalAttributes>>16)&0xf000;
                Require(unixType==0||unixType==0x8000||unixType==0x4000,"Archive special file denied");
                Require((entry.ExternalAttributes&0x400)==0,"Archive reparse denied");
                string dest=Path.GetFullPath(Path.Combine(destination,rel.Replace('/',Path.DirectorySeparatorChar)));
                Require(dest.StartsWith(destination+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase),"Archive escape");
                if(name.EndsWith('/')) {Directory.CreateDirectory(dest);Direct(dest);continue;}
                Require(files.Add(dest)&&entry.Length>=0&&entry.Length<=1024L*1024*1024,"Archive duplicate or entry size");
                total=checked(total+entry.Length);Require(total<=maxTotal,"Archive unpacked size limit");
                Directory.CreateDirectory(Path.GetDirectoryName(dest)!);Direct(Path.GetDirectoryName(dest)!);
                using var source=entry.Open();using var output=new FileStream(dest,FileMode.CreateNew,FileAccess.Write,FileShare.None);
                byte[] buffer=new byte[65536];long copied=0;int read;
                while((read=source.Read(buffer,0,buffer.Length))>0) {
                    copied=checked(copied+read);Require(copied<=entry.Length,"Archive length mismatch");
                    output.Write(buffer,0,read);
                }
                Require(copied==entry.Length,"Archive truncated");
            }
            Console.WriteLine("PHASE4_FLUTTER_ARCHIVE_VERIFIED "+prefix+" "+zip.Entries.Count+" "+total);
        }
    }
    static string HostedArchive(string variable,string temp) {
        string archive=Environment.GetEnvironmentVariable(variable)??throw new InvalidDataException("Hosted archive required");
        Require(Path.IsPathFullyQualified(archive)&&Path.GetDirectoryName(archive)!.Equals(temp,StringComparison.OrdinalIgnoreCase),"Archive outside hosted temp");
        return archive;
    }
    public static void Prepare(string sdk,string gitBin,string protectedRoot) {
        var arch=RuntimeInformation.ProcessArchitecture;
        string mode=AcceptanceEnvironment.RequireAuthorizedMode(out string temp);
        Require(arch==Architecture.X64||arch==Architecture.Arm64,"Hosted or local ARM64 architecture required");
        Direct(sdk);Direct(gitBin);Direct(protectedRoot);
        Require(!Directory.EnumerateFileSystemEntries(sdk).Any(),"Flutter SDK destination must be empty");
        Direct(temp);
        Unpack(HostedArchive("DSU_FIXTURE_FLUTTER_ARCHIVE",temp),sdk,"flutter/",ArchiveHash,3L*1024*1024*1024,8L*1024*1024*1024,250000);
        string cache=Path.Combine(sdk,"bin","cache");
        string engineVersion=Path.Combine(sdk,"bin","internal","engine.version");
        Require(File.ReadAllText(engineVersion).Trim()==Engine,"Flutter pinned engine mismatch");
        if(arch==Architecture.Arm64) {
            // The official base is x64. Do not run its VM or reuse its JIT
            // snapshot, engine artifacts or cache stamps. Everything below
            // is owned by this new disposable fixture; no live SDK mutation.
            Direct(cache);
            Directory.Delete(cache,true);
            Directory.CreateDirectory(cache);
            string dartRoot=Path.Combine(cache,"dart-sdk");
            Directory.CreateDirectory(dartRoot);
            string armHash=Environment.GetEnvironmentVariable("DSU_FIXTURE_FLUTTER_ARM64_DART_SHA256")??"";
            Require(System.Text.RegularExpressions.Regex.IsMatch(armHash,"^[a-f0-9]{64}$"),"Observed ARM64 Dart digest required");
            Unpack(HostedArchive("DSU_FIXTURE_FLUTTER_ARM64_DART_ARCHIVE",temp),dartRoot,"dart-sdk/",armHash,512L*1024*1024,2L*1024*1024*1024,50000,new[]{"LICENSE.dart_sdk_archive.md"});
            NativePe(Path.Combine(dartRoot,"bin","dart.exe"),arch);
            Require(File.ReadAllText(Path.Combine(dartRoot,"version")).Trim()==DartVersion,"Native ARM64 Dart version mismatch");
            File.WriteAllText(Path.Combine(cache,"engine-dart-sdk.stamp"),Engine+Environment.NewLine,System.Text.Encoding.ASCII);
        }
        // On both architectures, the archive may embed paths from the
        // publisher's build machine. Rebuild in the final protected layout.
        string oldConfig=Path.Combine(sdk,"packages","flutter_tools",".dart_tool");
        if(Directory.Exists(oldConfig)) {Direct(oldConfig);Directory.Delete(oldConfig,true);}
        foreach(string name in new[]{"flutter_tools.snapshot","flutter_tools.stamp"}) {
            string file=Path.Combine(cache,name);
            if(File.Exists(file)) {
                Require((File.GetAttributes(file)&FileAttributes.ReparsePoint)==0,"Unexpected snapshot reparse point");
                File.Delete(file);
            }
        }
        string dart=Path.Combine(cache,"dart-sdk","bin","dart.exe");
        NativePe(dart,arch);
        Require(File.ReadAllText(Path.Combine(cache,"dart-sdk","version")).Trim()==DartVersion,"Native Dart version mismatch");
        NativePe(Path.Combine(gitBin,"git.exe"),arch);
        string bin=Path.Combine(sdk,"bin"),flutter=Path.Combine(bin,"flutter.bat");
        Require(File.Exists(flutter)&&File.Exists(Path.Combine(sdk,"bin","cache","dart-sdk","bin","dart.exe")),"Flutter distribution layout missing");
        string pub=Path.Combine(sdk,"tool-pub-cache"),home=Path.Combine(protectedRoot,"flutter-bootstrap-home");
        Directory.CreateDirectory(pub);Directory.CreateDirectory(home);
        string scratch=Path.Combine(home,"temp");Directory.CreateDirectory(scratch);
        // Network is allowed ONLY for this trusted official bootstrap on the
        // hosted fixture owner. No user project code, user config or CI tokens.
        // The isolated child will use only prewarmed protected content.
        string windows=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        Require(!flutter.Any(c=>"\"&|<>%^!\r\n".Contains(c)),"Unsafe bootstrap path");
        var psi=new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,"cmd.exe")) {
            UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=sdk,
            Arguments="/d /s /v:off /c \"\""+flutter+"\" --no-version-check --suppress-analytics --version --machine\""
        };
        psi.Environment.Clear();
        foreach(var pair in new Dictionary<string,string>{
            ["SystemRoot"]=windows,["WINDIR"]=windows,["COMSPEC"]=Path.Combine(Environment.SystemDirectory,"cmd.exe"),
            ["PATH"]=gitBin+";"+Environment.SystemDirectory+";"+Path.Combine(Environment.SystemDirectory,"WindowsPowerShell","v1.0"),
            ["PROCESSOR_ARCHITECTURE"]=arch==Architecture.Arm64?"ARM64":"AMD64",
            ["PATHEXT"]=".COM;.EXE;.BAT;.CMD",["USERPROFILE"]=home,["HOME"]=home,["APPDATA"]=home,["LOCALAPPDATA"]=home,
            ["TEMP"]=scratch,["TMP"]=scratch,["PUB_CACHE"]=pub,["CI"]="true",["FLUTTER_SUPPRESS_ANALYTICS"]="true",
            ["DART_SUPPRESS_ANALYTICS"]="true",["GIT_CONFIG_GLOBAL"]="/dev/null",["GIT_CONFIG_NOSYSTEM"]="1",["GIT_TERMINAL_PROMPT"]="0"
        }) psi.Environment[pair.Key]=pair.Value;
        RunTrusted(psi,"Flutter host bootstrap");
        // Warm only universal engine artifacts and a fixed, benign fixture.
        // Never run project tests or user-supplied project code on the host.
        psi.Arguments="/d /s /v:off /c \"\""+flutter+"\" --no-version-check --suppress-analytics precache --universal\"";
        RunTrusted(psi,"Flutter universal precache");
        string offline=Path.GetDirectoryName(Path.GetDirectoryName(sdk)!)!;
        string work=Path.Combine(offline,"work","flutter-fixture"),projectPub=Path.Combine(offline,"cache","pub");
        Directory.CreateDirectory(work);Direct(work);Direct(projectPub);
        Directory.CreateDirectory(Path.Combine(work,"lib"));
        File.WriteAllText(Path.Combine(work,"pubspec.yaml"),"name: dsu_flutter_fixture\nversion: 1.0.0\npublish_to: none\nenvironment:\n  sdk: '>=3.12.0 <4.0.0'\ndependencies:\n  flutter:\n    sdk: flutter\n");
        File.WriteAllText(Path.Combine(work,"lib","fixture.dart"),"import 'package:flutter/widgets.dart';\n\nWidget fixture() => const SizedBox(width: 42);\n");
        psi.WorkingDirectory=work;
        psi.Environment["PUB_CACHE"]=projectPub;
        psi.Arguments="/d /s /v:off /c \"\""+flutter+"\" --no-version-check --suppress-analytics pub get\"";
        RunTrusted(psi,"Flutter fixture dependency prewarm");
        string lockFile=Path.Combine(work,"pubspec.lock"),configDir=Path.Combine(work,".dart_tool");
        Require(File.Exists(lockFile)&&File.Exists(Path.Combine(configDir,"package_config.json")),"Host fixture dependency output missing");
        File.Copy(lockFile,Path.Combine(protectedRoot,"flutter-fixture-expected.lock"));
        File.Delete(lockFile);Direct(configDir);Directory.Delete(configDir,true);
        NativePe(dart,arch);
        string tester=Path.Combine(cache,"artifacts","engine",arch==Architecture.Arm64?"windows-arm64":"windows-x64","flutter_tester.exe");
        NativePe(tester,arch);
        Require(File.ReadAllText(Path.Combine(cache,"dart-sdk","version")).Trim()==DartVersion,"Dart version changed after bootstrap");
        Require(File.ReadAllText(Path.Combine(cache,"engine-dart-sdk.stamp")).Trim()==Engine,"Dart engine stamp changed");
        Require(File.Exists(Path.Combine(cache,"flutter_tools.snapshot")),"Fresh tool snapshot missing");
        Console.WriteLine("PHASE4_FLUTTER_TRUSTED_HOST_PREPARED "+arch.ToString().ToLowerInvariant());
    }
    static void RunTrusted(ProcessStartInfo psi,string label) {
        using(var proc=Process.Start(psi)??throw new InvalidOperationException(label+" launch")) {
            if(!proc.WaitForExit(300000)) {
                proc.Kill(true);
                Require(proc.WaitForExit(10000),"Flutter bootstrap termination unverified");
                throw new TimeoutException(label+" timed out");
            }
            Require(proc.ExitCode==0,label+" failed");
        }
    }
}
