#Requires -RunAsAdministrator
param([switch]$VerifyOnly)

$ErrorActionPreference = 'Stop'
$application = 'C:\CRM-Kets'
$taskName = 'CRM Kets Documents'
$accountName = 'crm_kets_reader'
$relativeFiles = @(
    'scripts\logo-documents-worker.cjs'
    'dist\src\logo-documents\catalogue.query.js'
    'dist\src\logo-documents\core.js'
    'dist\src\logo-documents\receipt-report-core.js'
)
$task = Get-ScheduledTask -TaskName $taskName -TaskPath '\'
$reader = Get-LocalUser -Name $accountName
$allowedNames = @($accountName, "$env:COMPUTERNAME\$accountName", $reader.SID.Value)
if ($reader.Description -ne 'CRM Kets PDF worker (managed)' -or
    $task.Principal.UserId -notin $allowedNames -or $task.Principal.RunLevel -ne 'Limited' -or
    $task.State -ne 'Running') {
    throw 'Calisan CRM belge gorevi ve sinirli kullanici dogrulanamadi.'
}
$workerPath = Join-Path $application $relativeFiles[0]
$action = @($task.Actions)
if ($action.Count -ne 1 -or $action[0].WorkingDirectory -ne $application -or
    $action[0].Arguments -notlike "*`"$workerPath`"*" -or
    $action[0].Execute -notlike "$application\runtime\*\node.exe" -or
    !(Test-Path -LiteralPath $workerPath -PathType Leaf)) {
    throw 'CRM belge gorevinin uygulama yollari dogrulanamadi.'
}

$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
foreach ($relative in $relativeFiles) {
    $candidate = Join-Path $PSScriptRoot $relative
    $expectedHash = $manifest.files.PSObject.Properties[$relative].Value
    if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -ne $expectedHash) {
        throw "Paket dosyasinin ozeti dogrulanamadi: $relative"
    }
    & $action[0].Execute --check $candidate
    if ($LASTEXITCODE -ne 0) { throw "Sozdizimi kontrolu gecmedi: $relative" }
}

if ($VerifyOnly) {
    Write-Output 'CRM_TAHSILAT_GUNCELLEME_PAKETI_DOGRULANDI'
    return
}

function Wait-WorkerStopped {
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -eq 'Running') {
        if ((Get-Date) -ge $deadline) { throw 'CRM belge gorevi durdurulamadi.' }
        Start-Sleep -Milliseconds 500
    }
}

$backupFolder = Join-Path $application ('update-backups\receipts-' + [guid]::NewGuid().ToString('N'))
foreach ($relative in $relativeFiles) {
    $installed = Join-Path $application $relative
    if (Test-Path -LiteralPath $installed -PathType Leaf) {
        $backupFile = Join-Path $backupFolder $relative
        New-Item -ItemType Directory -Path (Split-Path $backupFile -Parent) -Force | Out-Null
        Copy-Item -LiteralPath $installed -Destination $backupFile
    }
}

$copyStarted = $false
try {
    Stop-ScheduledTask -TaskName $taskName -TaskPath '\'
    Wait-WorkerStopped
    $copyStarted = $true
    foreach ($relative in $relativeFiles) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $relative) -Destination (Join-Path $application $relative) -Force
    }
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    Start-Sleep -Seconds 10
    if ((Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -ne 'Running') {
        throw 'Guncellenen CRM belge gorevi calismiyor.'
    }
    Write-Output 'CRM_TAHSILAT_SERVISI_CALISIYOR'
    Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\' | Select-Object LastRunTime, LastTaskResult
} catch {
    if ($copyStarted) {
        Stop-ScheduledTask -TaskName $taskName -TaskPath '\'
        Wait-WorkerStopped
        foreach ($relative in $relativeFiles) {
            $backupFile = Join-Path $backupFolder $relative
            if (Test-Path -LiteralPath $backupFile -PathType Leaf) {
                Copy-Item -LiteralPath $backupFile -Destination (Join-Path $application $relative) -Force
            }
        }
    }
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    throw
}
