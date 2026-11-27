# Run from the extracted private installation bundle in elevated 64-bit PowerShell.
# No SMB share, firewall rule, Kets service change or automatic PDF import.
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$installDir = 'C:\CRM-Kets'
$filesRoot = 'C:\KETS\Storage\Files'
$accountName = 'crm_kets_reader'
$description = 'CRM Kets PDF worker (managed)'
$taskName = 'CRM Kets Documents'
if (!(Test-Path -LiteralPath $filesRoot -PathType Container)) { throw 'Kets dosya klasoru bulunamadi.' }
if (!(Test-Path -LiteralPath "$PSScriptRoot\worker.env")) { throw 'Ozel worker.env dosyasi kurulum paketinde bulunamadi.' }
$existing = Get-LocalUser -Name $accountName -ErrorAction SilentlyContinue
if ($existing -and $existing.Description -ne $description) { throw 'Bu isimde farkli bir hesap var. Mevcut hesap degistirilmedi.' }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $taskName }
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
& icacls.exe $installDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /Q
if ($LASTEXITCODE -ne 0) { throw 'Kurulum klasoru izinleri ayarlanamadi.' }
$randomBytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($randomBytes)
$rng.Dispose()
$passwordText = 'Crm!9' + [Convert]::ToBase64String($randomBytes)
$password = ConvertTo-SecureString $passwordText -AsPlainText -Force
if ($existing) { Set-LocalUser -Name $accountName -Password $password }
else { New-LocalUser -Name $accountName -Password $password -Description $description -PasswordNeverExpires | Out-Null }
$account = "$env:COMPUTERNAME\$accountName"
$users = Get-LocalGroup -SID 'S-1-5-32-545'
if (!(Get-LocalGroupMember -Group $users | Where-Object SID -eq (Get-LocalUser $accountName).SID)) { Add-LocalGroupMember -Group $users -Member $account }
Copy-Item -Path "$PSScriptRoot\*" -Destination $installDir -Recurse -Force
& icacls.exe $installDir /grant "${account}:(OI)(CI)RX" /T /Q
if ($LASTEXITCODE -ne 0) { throw 'Uygulama okuma izinleri ayarlanamadi.' }
& icacls.exe $filesRoot /grant "${account}:(OI)(CI)R" /Q
if ($LASTEXITCODE -ne 0) { throw 'Kets klasor okuma izni ayarlanamadi.' }
# Cap inherited permissions for this dedicated worker account only.
# Older generic-W denies on descendants can retain SYNCHRONIZE and block reads.
# Remove only this managed account's denies before rebuilding the precise mask.
& icacls.exe $filesRoot /remove:d $account /T /Q
if ($LASTEXITCODE -ne 0) { throw 'Onceki yonetilen hesap engelleri temizlenemedi.' }
& icacls.exe $filesRoot /deny "${account}:(OI)(CI)(WD,AD,WEA,WA,D,DC)" /T /Q
if ($LASTEXITCODE -ne 0) { throw 'Kets salt okuma siniri ayarlanamadi.' }
& "$installDir\Grant-Batch-Logon.ps1"
$release = Get-Content "$installDir\node-release.json" | ConvertFrom-Json
$archive = "$installDir\node-runtime.zip"
Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$($release.version)/$($release.file)" -OutFile $archive
if ((Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $release.sha256) { throw 'Node.js dosyasi dogrulanamadi.' }
Expand-Archive -LiteralPath $archive -DestinationPath "$installDir\runtime" -Force
$nodeDir = Join-Path "$installDir\runtime" $release.file.Replace('.zip','')
$node = Join-Path $nodeDir 'node.exe'
$env:Path = "$nodeDir;$env:Path"
Push-Location $installDir
try {
  & (Join-Path $nodeDir 'npm.cmd') ci --omit=dev --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'Aktarim bagimliliklari kurulamadi.' }
  $env:LOGO_DOCUMENT_ENV = "$installDir\worker.env"
  & $node "$installDir\scripts\logo-documents-worker.cjs" --check
  if ($LASTEXITCODE -ne 0) { throw 'SQL, dosya veya CRM baglantisi dogrulanamadi.' }
} finally { Pop-Location }
# Newly installed dependencies inherit the restricted application-directory ACL.
$action = New-ScheduledTaskAction -Execute $node -Argument "--env-file=`"$installDir\worker.env`" `"$installDir\scripts\logo-documents-worker.cjs`"" -WorkingDirectory $installDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$settings.AllowDemandStart = $true
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User $account -Password $passwordText -RunLevel Limited -Force | Out-Null
$passwordText = $null
# icacls can leave SYNCHRONIZE in inherited deny entries. Strip that bit only,
# with per-object DACL backups, before starting the limited worker.
& "$installDir\Repair-Read-Permission.ps1"
Start-Sleep -Seconds 3
$startedTask = Get-ScheduledTask -TaskName $taskName
$startedTask | Select-Object TaskName, State
$runInfo = Get-ScheduledTaskInfo -TaskName $taskName
$runInfo | Format-List LastRunTime, LastTaskResult
if ($startedTask.State -ne 'Running') {
    Write-Warning 'Gorev kaydedildi ancak calismiyor. Windows gorev gunlugunu kontrol edin; kurulumun calistigi henuz dogrulanmadi.'
} else {
    Write-Host 'Kurulum tamamlandi. Yalniz CRM kullanicisinin istedigi PDF okunup aktarilacak.'
}
