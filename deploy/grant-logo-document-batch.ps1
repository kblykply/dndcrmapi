# Grants one Windows user right to our managed non-admin account only.
# It never edits source files, folder ACLs, other accounts or deny policies.
#Requires -RunAsAdministrator
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$batchKetsUser = Get-LocalUser -Name 'crm_kets_reader'
if ($batchKetsUser.Description -ne 'CRM Kets PDF worker (managed)') {
    throw 'Beklenen yonetilen hesap bulunamadi. Haklar degistirilmedi.'
}
if (-not ('CrmKetsNativeBatchRightsV1' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class CrmKetsNativeBatchRightsV1 {
    [StructLayout(LayoutKind.Sequential)]
    private struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    private struct LsaAttributes {
        public uint Length; public IntPtr RootDirectory; public IntPtr ObjectName;
        public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
    }
    [DllImport("advapi32.dll")]
    private static extern uint LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")]
    private static extern uint LsaAddAccountRights(IntPtr policy, IntPtr sid, [In] LsaString[] rights, uint count);
    [DllImport("advapi32.dll")]
    private static extern uint LsaEnumerateAccountRights(IntPtr policy, IntPtr sid, out IntPtr rights, out uint count);
    [DllImport("advapi32.dll")]
    private static extern uint LsaNtStatusToWinError(uint status);
    [DllImport("advapi32.dll")]
    private static extern uint LsaClose(IntPtr policy);
    [DllImport("advapi32.dll")]
    private static extern uint LsaFreeMemory(IntPtr memory);
    private static void Check(uint status) {
        if (status != 0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
    }
    public static bool EnsureBatchRight(byte[] binarySid, bool apply) {
        const string wanted = "SeBatchLogonRight";
        IntPtr policy = IntPtr.Zero, sid = IntPtr.Zero, text = IntPtr.Zero, buffer = IntPtr.Zero;
        try {
            var attributes = new LsaAttributes();
            attributes.Length = (uint)Marshal.SizeOf(typeof(LsaAttributes));
            Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, apply ? 0x810u : 0x800u, out policy));
            sid = Marshal.AllocHGlobal(binarySid.Length);
            Marshal.Copy(binarySid, 0, sid, binarySid.Length);
            if (apply) {
                text = Marshal.StringToHGlobalUni(wanted);
                var right = new LsaString();
                right.Length = (ushort)Encoding.Unicode.GetByteCount(wanted);
                right.MaximumLength = (ushort)(right.Length + 2);
                right.Buffer = text;
                Check(LsaAddAccountRights(policy, sid, new[] { right }, 1));
            }
            uint count;
            uint result = LsaEnumerateAccountRights(policy, sid, out buffer, out count);
            if (result == 0xC0000034u) return false;
            Check(result);
            int size = Marshal.SizeOf(typeof(LsaString));
            for (uint i = 0; i < count; i++) {
                var right = (LsaString)Marshal.PtrToStructure(IntPtr.Add(buffer, checked((int)i * size)), typeof(LsaString));
                if (String.Equals(wanted, Marshal.PtrToStringUni(right.Buffer, right.Length / 2), StringComparison.Ordinal)) return true;
            }
            return false;
        } finally {
            if (buffer != IntPtr.Zero) LsaFreeMemory(buffer);
            if (text != IntPtr.Zero) Marshal.FreeHGlobal(text);
            if (sid != IntPtr.Zero) Marshal.FreeHGlobal(sid);
            if (policy != IntPtr.Zero) LsaClose(policy);
        }
    }
}
'@
}
$batchKetsSid = New-Object byte[] $batchKetsUser.SID.BinaryLength
$batchKetsUser.SID.GetBinaryForm($batchKetsSid, 0)
if (-not [CrmKetsNativeBatchRightsV1]::EnsureBatchRight($batchKetsSid, (-not $CheckOnly.IsPresent))) {
    throw 'BATCH_LOGON_RIGHT_MISSING'
}
Write-Host 'BATCH_LOGON_RIGHT_CONFIRMED: crm_kets_reader'
