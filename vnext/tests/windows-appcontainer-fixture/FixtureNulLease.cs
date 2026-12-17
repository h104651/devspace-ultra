using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using static JobNative;

// Disposable hosted CI only. A scoped, non-inherited ACE for one freshly
// created package SID, on the NUL device only. Never changes filesystem,
// network, ALL APPLICATION PACKAGES, or production configuration.
internal sealed class FixtureNulLease : IDisposable {
    const uint ReadControl=0x00020000, WriteDac=0x00040000, DaclSecurityInformation=4;
    const int SeKernelObject=6, ReadWrite=0x0012019f;
    IntPtr handle;
    byte[]? original;
    bool changed;
    [DllImport("advapi32.dll")]
    static extern uint GetSecurityInfo(IntPtr handle,int kind,uint info,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
    [DllImport("advapi32.dll")]
    static extern uint SetSecurityInfo(IntPtr handle,int kind,uint info,IntPtr owner,IntPtr group,IntPtr dacl,IntPtr sacl);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);
    static void Check(uint result) { if(result!=0) throw new Win32Exception((int)result,"NUL fixture DACL operation"); }
    static byte[] Bytes(RawAcl acl) {
        var bytes=new byte[acl.BinaryLength];acl.GetBinaryForm(bytes,0);return bytes;
    }
    RawAcl ReadAcl() {
        IntPtr descriptor=IntPtr.Zero;
        try {
            Check(GetSecurityInfo(handle,SeKernelObject,DaclSecurityInformation,out _,out _,out var acl,out _,out descriptor));
            if(acl==IntPtr.Zero) throw new InvalidOperationException("Refusing NULL NUL device DACL");
            int length=(ushort)Marshal.ReadInt16(acl,2);
            if(length<8) throw new InvalidOperationException("Invalid NUL device DACL");
            byte[] bytes=new byte[length];Marshal.Copy(acl,bytes,0,length);
            return new RawAcl(bytes,0);
        } finally {if(descriptor!=IntPtr.Zero)LocalFree(descriptor);}
    }
    void WriteAcl(byte[] bytes) {
        var ptr=Marshal.AllocHGlobal(bytes.Length);
        try {Marshal.Copy(bytes,0,ptr,bytes.Length);Check(SetSecurityInfo(handle,SeKernelObject,DaclSecurityInformation,IntPtr.Zero,IntPtr.Zero,ptr,IntPtr.Zero));}
        finally {Marshal.FreeHGlobal(ptr);}
    }
    internal static FixtureNulLease Acquire(SecurityIdentifier package) {
        if(!OperatingSystem.IsWindows()||Environment.GetEnvironmentVariable("GITHUB_ACTIONS")!="true"||
           Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT")!="github-hosted"||
           !System.Text.RegularExpressions.Regex.IsMatch(package.Value,@"^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$"))
            throw new InvalidOperationException("Scoped NUL fixture requires hosted runner and specific package SID");
        var lease=new FixtureNulLease();
        try {
            var sa=new SecurityAttributes {nLength=(uint)Marshal.SizeOf<SecurityAttributes>(),bInheritHandle=false};
            lease.handle=CreateFileW(@"\\.\NUL",ReadControl|WriteDac,3,ref sa,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,IntPtr.Zero);
            if(lease.handle==IntPtr.Zero||lease.handle==new IntPtr(-1))
                throw new Win32Exception(Marshal.GetLastWin32Error(),"Open NUL device security");
            var acl=lease.ReadAcl();
            lease.original=Bytes(acl);
            // A fresh SID must have no ACE already. Preserve all existing ACEs
            // and their order; append only, never override an existing deny.
            foreach(GenericAce ace in acl)
                if(ace is KnownAce known && known.SecurityIdentifier.Equals(package))
                    throw new InvalidOperationException("Unexpected pre-existing fixture SID ACE");
            acl.InsertAce(acl.Count,new CommonAce(AceFlags.None,AceQualifier.AccessAllowed,ReadWrite,package,false,null));
            byte[] expected=Bytes(acl);
            lease.changed=true; // even ambiguous native failure must restore
            lease.WriteAcl(expected);
            if(!Bytes(lease.ReadAcl()).SequenceEqual(expected)) throw new InvalidOperationException("Scoped NUL DACL verification failed");
            Console.WriteLine("FIXTURE_NUL_PACKAGE_LEASE PASS");
            return lease;
        } catch {lease.Dispose();throw;}
    }
    public void Dispose() {
        if(handle==IntPtr.Zero||handle==new IntPtr(-1))return;
        try {
            if(changed && original!=null) {
                WriteAcl(original);
                if(!Bytes(ReadAcl()).SequenceEqual(original)) throw new InvalidOperationException("NUL DACL restore verification failed");
                Console.WriteLine("FIXTURE_NUL_DACL_RESTORE PASS");
            }
        } finally {CloseHandle(handle);handle=IntPtr.Zero;}
    }
}
