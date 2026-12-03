using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using static JobNative;

// Hosted disposable VM only. Name lookup permissions for the exact fresh
// fixture package SID, NOT file/directory read rights. No owner changes,
// privilege escalation, persistent grants, wildcard SIDs or production use.
// See microsoft/mxc#694 and #1464; restore each original DACL independently.
internal sealed class FixtureDosPathLease : IDisposable {
    const uint ReadControl=0x00020000, WriteDac=0x00040000, Dacl=4;
    const int DirectoryQueryTraverse=0x00020003, LinkQuery=0x00020001, FileGenericRead=0x00120089;
    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeString { public ushort Length,MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes {
        public uint Length; public IntPtr RootDirectory,ObjectName; public uint Attributes;
        public IntPtr SecurityDescriptor,SecurityQualityOfService;
    }
    [DllImport("ntdll.dll")]
    static extern int NtOpenDirectoryObject(out IntPtr handle,uint access,ref ObjectAttributes attributes);
    [DllImport("ntdll.dll")]
    static extern int NtOpenSymbolicLinkObject(out IntPtr handle,uint access,ref ObjectAttributes attributes);
    [DllImport("ntdll.dll")]
    static extern int NtQuerySecurityObject(IntPtr handle,uint info,IntPtr descriptor,uint length,out uint needed);
    [DllImport("ntdll.dll")]
    static extern int NtSetSecurityObject(IntPtr handle,uint info,IntPtr descriptor);
    [DllImport("ntdll.dll")]
    static extern uint RtlNtStatusToDosError(int status);
    sealed class Entry {
        public readonly string Label;
        public readonly IntPtr Handle;
        public readonly byte[] Original;
        public bool Changed;
        public Entry(string label,IntPtr handle,byte[] original) {Label=label;Handle=handle;Original=original;}
    }
    readonly List<Entry> entries=new();
    static void Check(int status,string stage) {
        if(status<0)throw new Win32Exception(unchecked((int)RtlNtStatusToDosError(status)),stage+" (NTSTATUS=0x"+status.ToString("X8")+")");
    }
    static bool Valid(IntPtr h)=>h!=IntPtr.Zero&&h!=new IntPtr(-1);
    static IntPtr OpenNt(string name,bool directory) {
        IntPtr value=Marshal.StringToHGlobalUni(name), str=IntPtr.Zero;
        try {
            var us=new UnicodeString{Length=checked((ushort)(name.Length*2)),MaximumLength=checked((ushort)((name.Length+1)*2)),Buffer=value};
            str=Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
            Marshal.StructureToPtr(us,str,false);
            var attrs=new ObjectAttributes{Length=(uint)Marshal.SizeOf<ObjectAttributes>(),ObjectName=str,Attributes=0x40};
            IntPtr handle;
            int status=directory?NtOpenDirectoryObject(out handle,ReadControl|WriteDac,ref attrs):
                NtOpenSymbolicLinkObject(out handle,ReadControl|WriteDac,ref attrs);
            Check(status,"Open fixed namespace object "+name);
            if(!Valid(handle))throw new InvalidOperationException("Invalid namespace object handle");
            return handle;
        } finally {if(str!=IntPtr.Zero)Marshal.FreeHGlobal(str);Marshal.FreeHGlobal(value);}
    }
    static IntPtr OpenMountManager() {
        var sa=new SecurityAttributes{nLength=(uint)Marshal.SizeOf<SecurityAttributes>(),bInheritHandle=false};
        var h=CreateFileW(@"\\.\MountPointManager",ReadControl|WriteDac,7,ref sa,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,IntPtr.Zero);
        if(!Valid(h))throw new Win32Exception(Marshal.GetLastWin32Error(),"Open fixed mount-manager object");
        return h;
    }
    static byte[] Query(IntPtr handle) {
        int status=NtQuerySecurityObject(handle,Dacl,IntPtr.Zero,0,out uint length);
        // Expected length probe: STATUS_BUFFER_TOO_SMALL.
        if(status!=unchecked((int)0xc0000023)||length<20||length>65536)
            throw new InvalidOperationException("Unexpected namespace DACL size probe 0x"+status.ToString("X8"));
        IntPtr ptr=Marshal.AllocHGlobal(checked((int)length));
        try {
            Check(NtQuerySecurityObject(handle,Dacl,ptr,length,out uint actual),"Read namespace DACL");
            if(actual<20||actual>length)throw new InvalidOperationException("Invalid namespace descriptor length");
            byte[] result=new byte[checked((int)actual)];Marshal.Copy(ptr,result,0,result.Length);return result;
        } finally {Marshal.FreeHGlobal(ptr);}
    }
    static byte[] AclBytes(byte[] descriptor) {
        var raw=new RawSecurityDescriptor(descriptor,0);
        var acl=raw.DiscretionaryAcl??throw new InvalidOperationException("Refusing NULL namespace DACL");
        var bytes=new byte[acl.BinaryLength];acl.GetBinaryForm(bytes,0);return bytes;
    }
    static void Set(IntPtr handle,byte[] descriptor) {
        IntPtr ptr=Marshal.AllocHGlobal(descriptor.Length);
        try {Marshal.Copy(descriptor,0,ptr,descriptor.Length);Check(NtSetSecurityObject(handle,Dacl,ptr),"Write namespace DACL");}
        finally {Marshal.FreeHGlobal(ptr);}
    }
    void Grant(string label,IntPtr handle,int mask,SecurityIdentifier package) {
        Entry item;
        try {item=new Entry(label,handle,Query(handle));}
        catch {CloseHandle(handle);throw;}
        entries.Add(item);
        var raw=new RawSecurityDescriptor(item.Original,0);
        var acl=raw.DiscretionaryAcl??throw new InvalidOperationException("Refusing NULL namespace DACL");
        foreach(GenericAce ace in acl)
            if(ace is KnownAce known&&known.SecurityIdentifier.Equals(package))
                throw new InvalidOperationException("Unexpected pre-existing fixture package ACE");
        // Insert before inherited ACEs, preserve every original ACE and flags.
        int index=acl.Count;
        for(int i=0;i<acl.Count;i++)if((acl[i].AceFlags&AceFlags.Inherited)!=0){index=i;break;}
        acl.InsertAce(index,new CommonAce(AceFlags.None,AceQualifier.AccessAllowed,mask,package,false,null));
        byte[] desired=new byte[raw.BinaryLength];raw.GetBinaryForm(desired,0);
        item.Changed=true;
        Set(handle,desired);
        if(!AclBytes(Query(handle)).SequenceEqual(AclBytes(desired)))throw new InvalidOperationException("Namespace DACL grant verification failed: "+label);
        Console.WriteLine("FIXTURE_DOS_PATH_GRANT PASS "+label);
    }
    internal static FixtureDosPathLease Acquire(SecurityIdentifier package,string fixtureRoot) {
        if(!OperatingSystem.IsWindows()||RuntimeInformation.ProcessArchitecture!=Architecture.X64||
           Environment.GetEnvironmentVariable("GITHUB_ACTIONS")!="true"||
           Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT")!="github-hosted"||
           !System.Text.RegularExpressions.Regex.IsMatch(package.Value,@"^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$"))
            throw new InvalidOperationException("DOS path lease requires hosted x64 and exact package SID");
        string drive=Path.GetPathRoot(fixtureRoot)??"";
        if(drive.Length!=3||drive[1]!=':'||drive[2]!='\\'||!char.IsAsciiLetter(drive[0]))
            throw new InvalidOperationException("Unexpected fixture drive");
        var lease=new FixtureDosPathLease();
        try {
            lease.Grant("global-directory",OpenNt(@"\GLOBAL??",true),DirectoryQueryTraverse,package);
            lease.Grant("fixture-drive-link",OpenNt(@"\GLOBAL??\"+char.ToUpperInvariant(drive[0])+":",false),LinkQuery,package);
            lease.Grant("mount-manager-link",OpenNt(@"\GLOBAL??\MountPointManager",false),LinkQuery,package);
            lease.Grant("mount-manager-device",OpenMountManager(),FileGenericRead,package);
            return lease;
        } catch {lease.Dispose();throw;}
    }
    public void Dispose() {
        var failures=new List<Exception>();
        for(int i=entries.Count-1;i>=0;i--) {
            var item=entries[i];
            try {
                if(item.Changed) {
                    Set(item.Handle,item.Original);
                    if(!AclBytes(Query(item.Handle)).SequenceEqual(AclBytes(item.Original)))
                        throw new InvalidOperationException("Namespace DACL restore verification failed: "+item.Label);
                    Console.WriteLine("FIXTURE_DOS_PATH_RESTORE PASS "+item.Label);
                }
            } catch(Exception error){failures.Add(error);}
            finally {CloseHandle(item.Handle);}
        }
        entries.Clear();
        if(failures.Count!=0)throw new AggregateException("Namespace fixture restoration failed",failures);
    }
}
