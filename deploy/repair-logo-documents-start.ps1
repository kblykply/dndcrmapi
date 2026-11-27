# Refreshes credentials only for our managed, non-admin worker account/task.
# No Kets source-file/ACL, SQL-account, Windows administrator or firewall changes.
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$ketsTaskName = 'CRM Kets Documents'
$ketsUserName = 'crm_kets_reader'
$ketsAccount = "$env:COMPUTERNAME\$ketsUserName"
$ketsUser = Get-LocalUser -Name $ketsUserName
$ketsTask = Get-ScheduledTask -TaskName $ketsTaskName
if ($ketsUser.Description -ne 'CRM Kets PDF worker (managed)' -or $ketsTask.Principal.UserId -notmatch '(^|\\)crm_kets_reader$' -or $ketsTask.Principal.RunLevel -ne 'Limited') {
    throw 'Beklenen yonetilen hesap/gorev bulunamadi. Degisiklik yapilmadi.'
}
$ketsBackup = 'C:\CRM-Kets\task-before-credential-repair.xml'
if (!(Test-Path -LiteralPath $ketsBackup)) { Export-ScheduledTask -TaskName $ketsTaskName | Set-Content -LiteralPath $ketsBackup -Encoding UTF8 }
$ketsEntropy = New-Object byte[] 24
$ketsRandom = [Security.Cryptography.RandomNumberGenerator]::Create()
$ketsRandom.GetBytes($ketsEntropy)
$ketsRandom.Dispose()
$ketsSecret = 'Crm!9' + [BitConverter]::ToString($ketsEntropy).Replace('-','')
$ketsSecure = ConvertTo-SecureString $ketsSecret -AsPlainText -Force
Stop-ScheduledTask -TaskName $ketsTaskName
Set-LocalUser -Name $ketsUserName -Password $ketsSecure
Enable-LocalUser -Name $ketsUserName
$ketsTask.Settings.AllowDemandStart = $true
$ketsTask.Settings.DisallowStartIfOnBatteries = $false
$ketsTask.Settings.StopIfGoingOnBatteries = $false
$ketsTask.Settings.RunOnlyIfIdle = $false
Register-ScheduledTask -TaskName $ketsTaskName -Action $ketsTask.Actions -Trigger $ketsTask.Triggers -Settings $ketsTask.Settings -User $ketsAccount -Password $ketsSecret -RunLevel Limited -Force | Out-Null
$ketsSecret = $null
Start-ScheduledTask -TaskName $ketsTaskName
Start-Sleep -Seconds 5
Get-ScheduledTask -TaskName $ketsTaskName | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName $ketsTaskName | Format-List LastRunTime,LastTaskResult
