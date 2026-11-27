# Repairs only SYNCHRONIZE in this managed SID's explicit DENY ACEs.
# Every changed DACL is backed up before applying it; no source bytes are written.
# Other ACEs, source ownership, inheritance and write/delete denies are retained.
#Requires -RunAsAdministrator
& {
$ErrorActionPreference = 'Stop'
$ketsRoot = 'C:\KETS\Storage\Files'
$ketsUser = Get-LocalUser 'crm_kets_reader'
$ketsTask = Get-ScheduledTask -TaskName 'CRM Kets Documents'
if ($ketsUser.Description -ne 'CRM Kets PDF worker (managed)' -or $ketsTask.Principal.UserId -notmatch '(^|\\)crm_kets_reader$' -or $ketsTask.Principal.RunLevel -ne 'Limited') { throw 'Beklenen sinirli hesap/gorev bulunamadi.' }
$ketsItems = @((Get-Item -LiteralPath $ketsRoot)) + @(Get-ChildItem -LiteralPath $ketsRoot -Recurse -Force)
if (@($ketsItems | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 }).Count -gt 0) { throw 'Baglanti/junction bulundu. Degisiklik yapilmadi.' }
$ketsItems = @($ketsItems | Sort-Object { $_.FullName.Length })
$ketsBackup = 'C:\CRM-Kets\acl-before-sync-' + [guid]::NewGuid().ToString('N') + '.jsonl'
$ketsWriter = [IO.StreamWriter]::new($ketsBackup, $false, [Text.UTF8Encoding]::new($false))
$ketsChanged = 0
Stop-ScheduledTask -TaskName 'CRM Kets Documents'
try {
  foreach ($ketsItem in $ketsItems) {
    $ketsAcl = Get-Acl -LiteralPath $ketsItem.FullName
    $ketsRules = @($ketsAcl.GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $ketsUser.SID.Value -and $_.AccessControlType -eq 'Deny' -and (([int]$_.FileSystemRights -band 0x100000) -ne 0) })
    if ($ketsRules.Count -eq 0) { continue }
    $ketsWriter.WriteLine((@{path=$ketsItem.FullName;dacl=$ketsAcl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)} | ConvertTo-Json -Compress))
    $ketsWriter.Flush()
    foreach ($ketsRule in $ketsRules) {
      $ketsRights = [System.Security.AccessControl.FileSystemRights]([int]$ketsRule.FileSystemRights -band (-bnot 0x100000))
      $ketsAcl.RemoveAccessRuleSpecific($ketsRule)
      $ketsAcl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($ketsUser.SID,$ketsRights,$ketsRule.InheritanceFlags,$ketsRule.PropagationFlags,[System.Security.AccessControl.AccessControlType]::Deny))
    }
    Set-Acl -LiteralPath $ketsItem.FullName -AclObject $ketsAcl
    $ketsChanged++
  }
  Write-Output "Duzenlenen izin kaydi: $ketsChanged"
  $ketsPdf = 'C:\KETS\Storage\Files\2026\08\20260810\10\10280.pdf'
  $ketsFinal = @((Get-Acl -LiteralPath $ketsPdf).GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $ketsUser.SID.Value -and $_.AccessControlType -eq 'Deny' })
  $ketsFinal | Select-Object FileSystemRights,IsInherited,@{Name='Mask';Expression={'0x{0:X}' -f [int]$_.FileSystemRights}} | Format-List
  if ($ketsFinal.Count -eq 0 -or @($ketsFinal | Where-Object { ([int]$_.FileSystemRights -band 0x100000) -ne 0 -or ([int]$_.FileSystemRights -band 0x10156) -ne 0x10156 }).Count -gt 0) { throw 'Izin kontrolu gecmedi. Gorev durduruldu; ciktiyi paylasin.' }
  Start-ScheduledTask -TaskName 'CRM Kets Documents'
  Start-Sleep -Seconds 5
  Get-ScheduledTask -TaskName 'CRM Kets Documents' | Select-Object TaskName,State
} finally { $ketsWriter.Dispose() }
}
