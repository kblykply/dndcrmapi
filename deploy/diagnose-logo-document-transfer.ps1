# Adds bounded, non-sensitive failure codes to an older managed worker.
# Source file operations, ACLs, credentials and upload destinations are unchanged.
#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$ketsScript = 'C:\CRM-Kets\scripts\logo-documents-worker.cjs'
$ketsCode = [IO.File]::ReadAllText($ketsScript)
$ketsOld = ": 'DOCUMENT_TRANSFER_FAILED';"
if (!$ketsCode.Contains($ketsOld)) { throw 'Beklenen kod bulunamadi. Degisiklik yapilmadi.' }
$ketsNew = @'
: ([error.code, error.cause?.code, error.message].find(value => /^(EPERM|EACCES|ENOENT|UPLOAD_HTTP_[0-9]{3}|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|42501|23505|23502)$/.test(value || '')) || 'DOCUMENT_TRANSFER_FAILED');
'@
$ketsCode = $ketsCode.Replace($ketsOld, $ketsNew).Replace("if (!response.ok) throw Error('UPLOAD_FAILED');", "if (!response.ok) throw Error('UPLOAD_HTTP_' + response.status);")
$ketsCheck = 'C:\CRM-Kets\scripts\worker-diagnostic-check.cjs'
[IO.File]::WriteAllText($ketsCheck, $ketsCode, (New-Object Text.UTF8Encoding($false)))
& 'C:\CRM-Kets\runtime\node-v24.22.3-win-x64\node.exe' --check $ketsCheck
if ($LASTEXITCODE -ne 0) { throw 'Kod kontrolu basarisiz. Calisan servis degistirilmedi.' }
Copy-Item -LiteralPath $ketsScript -Destination ($ketsScript + '.before-diagnostic.bak') -Force
Stop-ScheduledTask -TaskName 'CRM Kets Documents'
Copy-Item -LiteralPath $ketsCheck -Destination $ketsScript -Force
Start-ScheduledTask -TaskName 'CRM Kets Documents'
Start-Sleep -Seconds 5
Get-ScheduledTask -TaskName 'CRM Kets Documents' | Select-Object TaskName,State
