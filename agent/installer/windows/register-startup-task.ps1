<#
.SYNOPSIS
  Registers (or removes) the ProcureMate Camera Helper autostart Scheduled Task.

.DESCRIPTION
  This replaces the old Startup-folder shortcut. A shortcut starts the helper once at
  sign-in and never notices it die, so a crash at 9am left the shelves unwatched until
  somebody signed in again — and nothing told anyone. A Scheduled Task can restart the
  process on failure, which is the entire reason for the change.

  Deliberately per-user and LeastPrivilege so the installer keeps
  PrivilegesRequired=lowest and never prompts for admin. That does mean autostart still
  waits for an interactive sign-in — which is also what keeps the status window, and
  the pairing screen it shows, on a real desktop. A Session 0 service would have no
  desktop at all.

  Invoked by procuremate-agent.iss at install and uninstall.

.PARAMETER ExePath
  Full path to the installed helper executable.

.PARAMETER Remove
  Unregister the task instead of creating it.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string] $ExePath,

  [switch] $Remove
)

$ErrorActionPreference = 'Stop'
$TaskName = 'ProcureMate Camera Helper'

try {
  if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    exit 0
  }

  if (-not (Test-Path -LiteralPath $ExePath)) {
    Write-Error "Helper executable not found at $ExePath"
    exit 1
  }

  # The explicit background flag distinguishes Windows sign-in from a person
  # opening the shortcut. Manual launches remain visible; sign-in starts quietly.
  $action = New-ScheduledTaskAction -Execute $ExePath -Argument '--background'
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  # LeastPrivilege: no elevation, no admin install.
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME `
    -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

  # -Force replaces a task left by a previous version rather than failing the install.
  Register-ScheduledTask -TaskName $TaskName `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Keeps ProcureMate monitoring your inventory. Restarts itself if it stops unexpectedly.' `
    -Force | Out-Null
  exit 0
}
catch {
  Write-Error $_
  exit 1
}
