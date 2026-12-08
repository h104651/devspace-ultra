using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

// Hosted x64 only; all paths originate from the disposable fixture owner.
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
    public static void Prepare(string sdk,string gitBin,string protectedRoot) {
        Require(OperatingSystem.IsWindows()&&RuntimeInformation.ProcessArchitecture==Architecture.X64&&
            Environment.GetEnvironmentVariable("GITHUB_ACTIONS")=="true"&&
            Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT")=="github-hosted","Hosted x64 fixture required");
        Direct(sdk);Direct(gitBin);Direct(protectedRoot);
        Require(!Directory.EnumerateFileSystemEntries(sdk).Any(),"Flutter SDK destination must be empty");
        string archive=Environment.GetEnvironmentVariable("DSU_FIXTURE_FLUTTER_ARCHIVE")??throw new InvalidDataException("Pinned Flutter archive required");
        string temp=Path.GetFullPath(Environment.GetEnvironmentVariable("RUNNER_TEMP")??throw new InvalidDataException("Hosted temp required"));
        Require(Path.IsPathFullyQualified(archive)&&Path.GetDirectoryName(archive)!.Equals(temp,StringComparison.OrdinalIgnoreCase),"Archive outside hosted temp");
        Direct(temp);
        var info=new FileInfo(archive);
        Require(info.Exists&&(info.Attributes&FileAttributes.ReparsePoint)==0&&info.Length>0&&info.Length<=3L*1024*1024*1024,"Archive bounds");
        using(var input=File.OpenRead(archive)) {
            Require(Convert.ToHexString(SHA256.HashData(input)).Equals(ArchiveHash,StringComparison.OrdinalIgnoreCase),"Flutter archive hash mismatch");
            input.Position=0;
            using var zip=new ZipArchive(input,ZipArchiveMode.Read);
            Require(zip.Entries.Count<=250000,"Flutter archive entry limit");
            long total=0;
            var files=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach(var entry in zip.Entries) {
                string name=entry.FullName;
                Require(name.StartsWith("flutter/",StringComparison.Ordinal)&&!name.Contains('\\')&&!name.Contains(':')&&name.Length<=512,"Flutter archive path denied");
                string rel=name.Substring(8).TrimEnd('/');
                if(rel.Length==0) continue;
                Require(rel.Split('/').All(s=>s.Length>0&&s!="."&&s!=".."&&!s.EndsWith('.')&&!s.EndsWith(' ')),"Flutter archive traversal denied");
                int unixType=(entry.ExternalAttributes>>16)&0xf000;
                Require(unixType==0||unixType==0x8000||unixType==0x4000,"Flutter archive special file denied");
                Require((entry.ExternalAttributes&0x400)==0,"Flutter archive reparse denied");
                string dest=Path.GetFullPath(Path.Combine(sdk,rel.Replace('/',Path.DirectorySeparatorChar)));
                Require(dest.StartsWith(sdk+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase),"Flutter archive escape");
                if(name.EndsWith('/')) {Directory.CreateDirectory(dest);Direct(dest);continue;}
                Require(files.Add(dest)&&entry.Length>=0&&entry.Length<=1024L*1024*1024,"Flutter archive duplicate or entry size");
                total=checked(total+entry.Length);Require(total<=8L*1024*1024*1024,"Flutter unpacked size limit");
                Directory.CreateDirectory(Path.GetDirectoryName(dest)!);Direct(Path.GetDirectoryName(dest)!);
                using var source=entry.Open();using var output=new FileStream(dest,FileMode.CreateNew,FileAccess.Write,FileShare.None);
                byte[] buffer=new byte[65536];long copied=0;int read;
                while((read=source.Read(buffer,0,buffer.Length))>0) {
                    copied=checked(copied+read);Require(copied<=entry.Length,"Flutter archive length mismatch");
                    output.Write(buffer,0,read);
                }
                Require(copied==entry.Length,"Flutter archive truncated");
            }
            Console.WriteLine("PHASE4_FLUTTER_ARCHIVE_VERIFIED x64 "+zip.Entries.Count+" "+total);
        }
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
            ["PATHEXT"]=".COM;.EXE;.BAT;.CMD",["USERPROFILE"]=home,["HOME"]=home,["APPDATA"]=home,["LOCALAPPDATA"]=home,
            ["TEMP"]=scratch,["TMP"]=scratch,["PUB_CACHE"]=pub,["CI"]="true",["FLUTTER_SUPPRESS_ANALYTICS"]="true",
            ["DART_SUPPRESS_ANALYTICS"]="true",["GIT_CONFIG_GLOBAL"]="NUL",["GIT_CONFIG_NOSYSTEM"]="1",["GIT_TERMINAL_PROMPT"]="0"
        }) psi.Environment[pair.Key]=pair.Value;
        using(var proc=Process.Start(psi)??throw new InvalidOperationException("Flutter host bootstrap launch")) {
            if(!proc.WaitForExit(300000)) {
                proc.Kill(true);
                Require(proc.WaitForExit(10000),"Flutter bootstrap termination unverified");
                throw new TimeoutException("Flutter host bootstrap timed out");
            }
            Require(proc.ExitCode==0,"Flutter host bootstrap failed");
        }
        Console.WriteLine("PHASE4_FLUTTER_TRUSTED_HOST_PREPARED x64");
    }
}
