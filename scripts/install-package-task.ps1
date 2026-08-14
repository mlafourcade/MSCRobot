<#
.SYNOPSIS
    Registers (or removes) the MSCRobotPackages watcher in the Windows Task Scheduler.

.DESCRIPTION
    Runs `packageScheduler.js --once` on a repeating trigger - the cruise+flight package
    finder, separate from the flight-only MSCRobot task. Survives closing the terminal and
    rebooting, and catches up a run that was missed while the machine was off.

    A package search opens several browsers in sequence (the cruise site, then one per
    flight lookup tried) and can run for a long while, so the default interval is much
    longer than the flight-only task's.

    The task runs only while you are logged on, which avoids storing your password. The
    trade-off is that it does not run at the lock screen if you sign out entirely.

.PARAMETER IntervalHours
    How often to run. Default 6.

.PARAMETER TaskName
    Name in the Task Scheduler library. Default "MSCRobotPackages".

.PARAMETER Remove
    Unregister the task instead of creating it.

.PARAMETER WakeToRun
    Wake the computer to run. Off by default.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-package-task.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-package-task.ps1 -IntervalHours 12

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-package-task.ps1 -Remove
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [ValidateRange(1, 48)]
    [int]$IntervalHours = 6,

    [string]$TaskName = 'MSCRobotPackages',

    [switch]$Remove,

    [switch]$WakeToRun
)

$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
# The scheduler is TypeScript compiled to dist/, so `npm run build` must have run.
$entryPoint = Join-Path $projectRoot 'dist\packageScheduler.js'

function Write-Step($message) {
    Write-Host "  $message"
}

if ($Remove) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "Tarefa '$TaskName' nao esta registrada. Nada a fazer."
        return
    }

    if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Tarefa '$TaskName' removida."
    }
    return
}

Write-Host "Instalando a tarefa agendada '$TaskName'"

# --- Preconditions -----------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw "node.exe nao encontrado no PATH. Instale o Node.js ou ajuste o PATH."
}
Write-Step "node: $($node.Source)"

if (-not (Test-Path $entryPoint)) {
    throw "$entryPoint nao encontrado. Rode 'npm run build' antes de instalar a tarefa."
}
Write-Step "script: $entryPoint"

if (-not (Test-Path (Join-Path $projectRoot '.env'))) {
    Write-Warning "Nao encontrei .env - a tarefa vai rodar sem notificacao no Telegram."
}

# packageWatches.json drives the search; a broken file would only surface at the first run.
$watchesFile = Join-Path $projectRoot 'packageWatches.json'
if (-not (Test-Path $watchesFile)) {
    throw "packageWatches.json nao encontrado em $projectRoot"
}
Write-Step "config: $watchesFile"

# --- Task definition ---------------------------------------------------------------
$action = New-ScheduledTaskAction `
    -Execute $node.Source `
    -Argument 'dist\packageScheduler.js --once' `
    -WorkingDirectory $projectRoot

# Start a few minutes out so installing does not immediately fire a run, then repeat
# indefinitely. -Once + RepetitionInterval is the form that survives a reboot cleanly.
$startAt = (Get-Date).AddMinutes(5)
$trigger = New-ScheduledTaskTrigger -Once -At $startAt `
    -RepetitionInterval (New-TimeSpan -Hours $IntervalHours)

$settingsArgs = @{
    StartWhenAvailable         = $true   # catch up a run missed while the PC was off
    DontStopIfGoingOnBatteries = $true
    AllowStartIfOnBatteries    = $true
    MultipleInstances          = 'IgnoreNew'  # never stack searches on top of each other
    ExecutionTimeLimit         = (New-TimeSpan -Hours 3)  # a package search opens many browsers in sequence
    RestartCount               = 2
    RestartInterval            = (New-TimeSpan -Minutes 10)
}
if ($WakeToRun) { $settingsArgs['WakeToRun'] = $true }

$settings = New-ScheduledTaskSettingsSet @settingsArgs

# Interactive principal: no stored password, runs under your session.
$principal = New-ScheduledTaskPrincipal `
    -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType Interactive `
    -RunLevel Limited

$description = "Cruza cruzeiros MSC com passagens aereas (packageWatches.json) e notifica no Telegram. " +
               "Repete a cada $IntervalHours hora(s)."

if ($PSCmdlet.ShouldProcess($TaskName, 'Register scheduled task')) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Write-Step 'tarefa ja existia, substituindo'
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description $description | Out-Null

    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Host ''
    Write-Host "Tarefa '$TaskName' registrada."
    Write-Host "  intervalo:        a cada $IntervalHours hora(s)"
    Write-Host "  primeira execucao: $($info.NextRunTime)"
    Write-Host "  logs:             $(Join-Path $projectRoot 'logs')"
    Write-Host ''
    Write-Host 'Comandos uteis:'
    Write-Host "  Start-ScheduledTask -TaskName $TaskName      # rodar agora"
    Write-Host "  Get-ScheduledTaskInfo -TaskName $TaskName    # ultimo resultado"
    Write-Host "  powershell -File scripts\install-package-task.ps1 -Remove"
}
