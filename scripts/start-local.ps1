param(
  [switch]$EnableFeishu,
  [string]$TaskboardRoot = $null
)

$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$taskboardDefaultCandidates = @(
  (Join-Path $root 'taskboard')
)

function Resolve-TaskboardRoot(
  [string]$ExplicitRoot = $null,
  [string[]]$DefaultCandidates = $null,
  [switch]$RequireServerOnly
) {
  $hasExplicitOverride = -not [string]::IsNullOrWhiteSpace($ExplicitRoot)
  $hasEnvironmentOverride = -not [string]::IsNullOrWhiteSpace($env:CODEX_TASKBOARD_ROOT)
  $candidates = if ($hasExplicitOverride) {
    @($ExplicitRoot)
  } elseif ($hasEnvironmentOverride) {
    @($env:CODEX_TASKBOARD_ROOT)
  } elseif ($null -ne $DefaultCandidates -and $DefaultCandidates.Count -gt 0) {
    @($DefaultCandidates)
  } else {
    @($taskboardDefaultCandidates)
  }
  $checked = New-Object System.Collections.ArrayList
  foreach ($candidate in $candidates) {
    $requestedRoot = [string]$candidate
    if ([string]::IsNullOrWhiteSpace($requestedRoot)) { continue }
    if (-not [System.IO.Path]::IsPathRooted($requestedRoot)) {
      if ($hasExplicitOverride -or $hasEnvironmentOverride) {
        throw "Taskboard root must be an absolute path: $requestedRoot"
      }
      [void]$checked.Add("$requestedRoot (not absolute)")
      continue
    }
    try {
      $resolvedRoot = (Resolve-Path -LiteralPath $requestedRoot -ErrorAction Stop).Path
    } catch {
      [void]$checked.Add("$requestedRoot (not found)")
      continue
    }
    $serverEntry = Join-Path $resolvedRoot 'server\index.mjs'
    $webEntry = Join-Path $resolvedRoot 'dist\web\index.html'
    if ((Test-Path -LiteralPath $serverEntry -PathType Leaf) -and
      ($RequireServerOnly -or (Test-Path -LiteralPath $webEntry -PathType Leaf))) {
      return $resolvedRoot
    }
    if ($hasExplicitOverride -or $hasEnvironmentOverride) {
      $expectedEntries = if ($RequireServerOnly) { 'server\index.mjs' } else { 'server\index.mjs and dist\web\index.html' }
      throw "Taskboard root is incomplete: $resolvedRoot. Expected $expectedEntries."
    }
    $missingEntries = if ($RequireServerOnly) { 'server\index.mjs' } else { 'server\index.mjs or dist\web\index.html' }
    [void]$checked.Add("$resolvedRoot (missing $missingEntries)")
  }
  if ($checked.Count -gt 0) {
    throw "No complete Taskboard checkout was found. Checked: $($checked -join '; '). Set -TaskboardRoot or CODEX_TASKBOARD_ROOT to a Taskboard checkout."
  }
  throw 'No Taskboard root candidates were configured. Set -TaskboardRoot or CODEX_TASKBOARD_ROOT.'
}

$taskboardRoot = Resolve-TaskboardRoot $TaskboardRoot $taskboardDefaultCandidates -RequireServerOnly
$runtime = Join-Path $root '.runtime'
$logs = Join-Path $runtime 'logs'
$taskboardData = Join-Path $runtime 'taskboard'
$bridgeData = Join-Path $runtime 'bridge'
$config = Join-Path $root 'config\bridge.local.json'
$packageRegistry = if ([string]::IsNullOrWhiteSpace($env:CODEX_FEISHU_PACKAGES_PATH)) {
  Join-Path $root 'config\taskboard-feishu-packages.json'
} else {
  $env:CODEX_FEISHU_PACKAGES_PATH
}
if (-not [System.IO.Path]::IsPathRooted($packageRegistry)) {
  throw "CODEX_FEISHU_PACKAGES_PATH must be an absolute path: $packageRegistry"
}
$taskboardPidFile = Join-Path $runtime 'taskboard.pid'
$bridgePidFile = Join-Path $runtime 'bridge.pid'
$taskboardIdentityFile = Join-Path $runtime 'taskboard.process.json'
$bridgeIdentityFile = Join-Path $runtime 'bridge.process.json'
$bridgeModeFile = Join-Path $runtime 'bridge.feishu-mode'
$taskboardStdout = Join-Path $logs 'taskboard.stdout.log'
$taskboardStderr = Join-Path $logs 'taskboard.stderr.log'
$bridgeStdout = Join-Path $logs 'bridge.stdout.log'
$bridgeStderr = Join-Path $logs 'bridge.stderr.log'
$launcher = Join-Path $root 'scripts\detached-launcher.mjs'
. (Join-Path $root 'scripts\process-identity.ps1')
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$node = if ($nodeCommand) { $nodeCommand.Source } else { 'C:\Program Files\nodejs\node.exe' }
$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
$npm = if ($npmCommand) { $npmCommand.Source } else { 'npm.cmd' }
. (Join-Path $PSScriptRoot 'codex-discovery.ps1')
$codexExecutable = Resolve-CodexExecutable -ExplicitExecutable $env:CODEX_EXECUTABLE -NpmCommand $npm
if ([string]::IsNullOrWhiteSpace($codexExecutable)) {
  throw 'Codex executable was not found. No candidate passed the Codex CLI version check. Automatic discovery checked PATH, Codex Desktop CLI directories and npm vendor locations. Run scripts/check-local.ps1 -DependenciesOnly; for an existing custom CLI, set CODEX_EXECUTABLE for this process.'
}

foreach ($directory in @($runtime, $logs, $taskboardData, $bridgeData)) {
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
}
if (-not (Test-Path $config)) {
  Copy-Item (Join-Path $root 'config\bridge.example.json') $config
  Write-Host "Created local config: $config"
}
if (Test-Path -LiteralPath $packageRegistry -PathType Container) {
  throw "Auto-Cut package registry path is not a regular file: $packageRegistry"
}
if (-not (Test-Path -LiteralPath $packageRegistry -PathType Leaf)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $packageRegistry) | Out-Null
  Copy-Item (Join-Path $root 'config\autocut-packages.example.json') $packageRegistry
  Write-Host "Created package registry: $packageRegistry"
}
function Build-TaskboardWeb([string]$TaskboardRoot) {
  Push-Location -LiteralPath $TaskboardRoot
  try {
    & $npm run 'build:web'
    if ($LASTEXITCODE -ne 0) {
      throw "Taskboard web build failed with exit code $LASTEXITCODE."
    }
  } finally {
    Pop-Location
  }
}

function Test-Ready(
  [string]$Url,
  [int]$ExpectedPid = 0,
  [int]$Port = 0,
  [string]$ExpectedScript = $null,
  [string]$ExpectedExecutable = $null,
  [object]$ExpectedIdentity = $null
) {
  if ($ExpectedPid -gt 0) {
    if (-not (Test-ExpectedNodeProcess $ExpectedPid $ExpectedScript $ExpectedExecutable $ExpectedIdentity $Port)) { return $false }
  }
  try {
    if ((Invoke-WebRequest $Url -UseBasicParsing -TimeoutSec 2).StatusCode -ne 200) { return $false }
  } catch { return $false }
  if ($ExpectedPid -le 0) { return $true }
  return (Test-ExpectedNodeProcess $ExpectedPid $ExpectedScript $ExpectedExecutable $ExpectedIdentity $Port)
}

function Wait-Ready(
  [string]$Name,
  [string]$Url,
  [int]$ExpectedPid,
  [int]$Port,
  [string]$ExpectedScript,
  [string]$ExpectedExecutable,
  [object]$ExpectedIdentity
) {
  $deadline = (Get-Date).AddSeconds(15)
  do {
    if (Test-Ready $Url $ExpectedPid $Port $ExpectedScript $ExpectedExecutable $ExpectedIdentity) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw "$Name is not ready"
}

$startedNodes = New-Object System.Collections.ArrayList

function Stop-ValidatedNode([object]$Process, [string]$Script, [object]$ExpectedIdentity, [string]$ExpectedExecutable) {
  Stop-IdentityVerifiedNodeProcess $Process $Script $ExpectedIdentity $ExpectedExecutable | Out-Null
}

function Get-FeishuListenerState {
  try {
    $health = Invoke-RestMethod -Method Get -Uri 'http://127.0.0.1:47824/health' -TimeoutSec 2
    if ($health.feishuListener -and $health.feishuListener.state) {
      return [string]$health.feishuListener.state
    }
  } catch {}
  return $null
}

function Get-ExpectedListenerState([string]$RequestedMode) {
  if ($RequestedMode -eq 'enabled') { return 'sdk_managed' }
  return 'disabled'
}

function New-BridgeSecret {
  $configured = [string]$env:CODEX_FEISHU_BRIDGE_SECRET
  if (-not [string]::IsNullOrWhiteSpace($configured)) {
    if ($configured -match '[\x00-\x1f\x7f]') {
      throw 'CODEX_FEISHU_BRIDGE_SECRET contains control characters.'
    }
    return $configured
  }

  return ([Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N'))
}

function Test-StartedNodeIdentity([object]$Process, [hashtable]$Entry) {
  if ($null -eq $Entry.CreationDate) { return $false }
  $currentCreation = Get-ProcessCreationTicks $Process
  if ($null -eq $currentCreation) { return $false }
  return $currentCreation -eq $Entry.CreationDate
}

function Set-ProcessMarkers(
  [string]$PidFile,
  [string]$IdentityFile,
  [object]$Process,
  [string]$ModeFile = $null,
  [string]$RequestedMode = $null,
  [object]$ExpectedPidSnapshot = $null,
  [object]$ExpectedIdentitySnapshot = $null,
  [object]$ExpectedModeSnapshot = $null
) {
  if ($null -ne $ExpectedPidSnapshot -or $null -ne $ExpectedIdentitySnapshot -or $null -ne $ExpectedModeSnapshot) {
    if (-not (Test-ProcessMarkerFileSnapshot $PidFile $ExpectedPidSnapshot) -or
      -not (Test-ProcessMarkerFileSnapshot $IdentityFile $ExpectedIdentitySnapshot) -or
      (-not [string]::IsNullOrWhiteSpace($ModeFile) -and
        -not (Test-ProcessMarkerFileSnapshot $ModeFile $ExpectedModeSnapshot))) {
      throw 'Process markers changed before ownership could be persisted.'
    }
  }
  Set-Content -LiteralPath $PidFile -Value $Process.ProcessId -NoNewline
  Write-PersistedProcessIdentity $IdentityFile $Process
  if (-not [string]::IsNullOrWhiteSpace($ModeFile)) {
    Set-Content -LiteralPath $ModeFile -Value $RequestedMode -NoNewline
  }
}

function Remove-ProcessMarkerFilesIfUnchanged(
  [string]$PidFile,
  [string]$IdentityFile,
  [string]$ModeFile,
  [object]$PidSnapshot,
  [object]$IdentitySnapshot,
  [object]$ModeSnapshot
) {
  if (-not (Test-ProcessMarkerFileSnapshot $PidFile $PidSnapshot) -or
    -not (Test-ProcessMarkerFileSnapshot $IdentityFile $IdentitySnapshot)) {
    return $false
  }
  if (-not [string]::IsNullOrWhiteSpace($ModeFile) -and
    -not (Test-ProcessMarkerFileSnapshot $ModeFile $ModeSnapshot)) {
    return $false
  }
  try {
    if ([bool]$PidSnapshot.Exists) {
      Remove-Item -LiteralPath $PidFile -Force -ErrorAction Stop
    }
    if ([bool]$IdentitySnapshot.Exists) {
      Remove-Item -LiteralPath $IdentityFile -Force -ErrorAction Stop
    }
    if (-not [string]::IsNullOrWhiteSpace($ModeFile) -and [bool]$ModeSnapshot.Exists) {
      Remove-Item -LiteralPath $ModeFile -Force -ErrorAction Stop
    }
    return $true
  } catch {
    return $false
  }
}

function Remove-StartedMarkers([hashtable]$Entry, [object]$ExpectedIdentity) {
  $additionalFiles = if ([string]::IsNullOrWhiteSpace($Entry.ModeFile)) { @() } else { @($Entry.ModeFile) }
  $additionalSnapshots = if ($additionalFiles.Count -eq 0) { @() } else { @($Entry.ModeSnapshot) }
  Remove-PersistedProcessMarkersIfMatch $Entry.PidFile $Entry.IdentityFile $ExpectedIdentity $additionalFiles $additionalSnapshots | Out-Null
}

function Stop-ExistingLocalNodeForEphemeralSecret(
  [string]$Name,
  [string]$PidFile,
  [string]$IdentityFile,
  [string]$Script,
  [string]$ModeFile = $null,
  [int]$Port = 0
) {
  $pidPathPresent = Test-Path -LiteralPath $PidFile
  $identityPathPresent = Test-Path -LiteralPath $IdentityFile
  $pidSnapshot = Get-ProcessMarkerFileSnapshot $PidFile
  $identitySnapshot = Get-ProcessMarkerFileSnapshot $IdentityFile
  $modeSnapshot = if ([string]::IsNullOrWhiteSpace($ModeFile)) { $null } else { Get-ProcessMarkerFileSnapshot $ModeFile }

  if ($pidPathPresent -or $identityPathPresent) {
    $persistedPid = Read-PersistedProcessId $PidFile
    $persistedIdentity = Read-PersistedProcessIdentity $IdentityFile
    if ($null -eq $persistedPid -or -not $persistedIdentity -or
      [int]$persistedIdentity.Pid -ne [int]$persistedPid) {
      if ($null -eq $persistedPid) {
        throw "Cannot safely restart $Name for an ephemeral Bridge secret because its process markers are missing or invalid."
      }
      $query = Get-ProcessQueryResult $persistedPid
      if (-not $query.Succeeded) {
        throw "Cannot safely query $Name PID $persistedPid before the paired restart. ($($query.Error))"
      }
      if ($query.Process) {
        throw "Cannot safely restart $Name for an ephemeral Bridge secret because its process markers are missing or invalid."
      }
      if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidSnapshot $identitySnapshot $modeSnapshot)) {
        throw "Could not clear stale $Name process markers after confirming PID $persistedPid is absent."
      }
    } else {
      $query = Get-ProcessQueryResult $persistedPid
      if (-not $query.Succeeded) {
        throw "Cannot safely query $Name PID $persistedPid before the paired restart. ($($query.Error))"
      }
      if ($query.Process) {
        if (-not (Test-PersistedProcessIdentity $query.Process $persistedIdentity)) {
          $currentIdentity = New-PersistedProcessIdentity $query.Process
          if (-not $currentIdentity -or
            [int]$currentIdentity.Pid -ne [int]$persistedIdentity.Pid -or
            [long]$currentIdentity.CreationTicks -eq [long]$persistedIdentity.CreationTicks) {
            throw "Cannot safely restart $Name because its current process identity could not be read."
          }
          if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidSnapshot $identitySnapshot $modeSnapshot)) {
            throw "Could not clear stale $Name process markers after detecting a reused PID."
          }
        } else {
          if (-not (Test-NodeScriptProcess $query.Process $Script $node)) {
            throw "Cannot safely restart $Name because its persisted process does not match the expected script."
          }
          Stop-ValidatedNode $query.Process $Script $persistedIdentity $node

          $additionalFiles = if ([string]::IsNullOrWhiteSpace($ModeFile)) { @() } else { @($ModeFile) }
          $additionalSnapshots = if ($additionalFiles.Count -eq 0) { @() } else { @($modeSnapshot) }
          if (-not (Remove-PersistedProcessMarkersIfMatch $PidFile $IdentityFile $persistedIdentity $additionalFiles $additionalSnapshots)) {
            throw "Could not clear $Name process markers after the paired restart check."
          }
          return
        }
      } else {
        $additionalFiles = if ([string]::IsNullOrWhiteSpace($ModeFile)) { @() } else { @($ModeFile) }
        $additionalSnapshots = if ($additionalFiles.Count -eq 0) { @() } else { @($modeSnapshot) }
        if (-not (Remove-PersistedProcessMarkersIfMatch $PidFile $IdentityFile $persistedIdentity $additionalFiles $additionalSnapshots)) {
          throw "Could not clear $Name process markers after the paired restart check."
        }
        return
      }
    }
  }

  $existing = Get-CimInstance Win32_Process |
    Where-Object {
      (Test-NodeScriptProcess $_ $Script $node) -and
      ($Port -le 0 -or (Test-ListeningPortOwner $Port $_.ProcessId))
    } |
    Sort-Object CreationDate -Descending |
    Select-Object -First 1
  if (-not $existing) { return }

  $verified = Get-VerifiedCurrentNodeProcess $existing $Script $Port $node
  $verifiedIdentity = New-PersistedProcessIdentity $verified
  if (-not $verified -or -not $verifiedIdentity) {
    throw "Cannot safely restart unmarked $Name before creating an ephemeral Bridge secret."
  }
  Stop-ValidatedNode $verified $Script $verifiedIdentity $node
}

function Invoke-DetachedLauncher(
  [string]$Node,
  [string[]]$Arguments,
  [hashtable]$Environment
) {
  $previousEnvironment = @{}
  $processEnvironment = [Environment]::GetEnvironmentVariables('Process')
  try {
    foreach ($entry in $Environment.GetEnumerator()) {
      $name = [string]$entry.Key
      if ($name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
        throw "Invalid environment variable name: $name"
      }
      $existingName = $null
      foreach ($candidateName in $processEnvironment.Keys) {
        if ([string]::Equals([string]$candidateName, $name, [StringComparison]::OrdinalIgnoreCase)) {
          $existingName = [string]$candidateName
          break
        }
      }
      $previousEnvironment[$name] = [pscustomobject]@{
        Present = $null -ne $existingName
        Name = if ($null -ne $existingName) { $existingName } else { $name }
        Value = if ($null -ne $existingName) {
          [Environment]::GetEnvironmentVariable($existingName, 'Process')
        } else {
          $null
        }
      }
      [Environment]::SetEnvironmentVariable($name, [string]$entry.Value, 'Process')
    }

    $output = @(& $Node @Arguments)
    return [pscustomobject]@{
      Output = $output
      ExitCode = $LASTEXITCODE
    }
  } finally {
    foreach ($entry in $previousEnvironment.GetEnumerator()) {
      if ($entry.Value.Present) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value.Value, 'Process')
      } else {
        Remove-Item -LiteralPath "Env:$($entry.Key)" -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

function Start-LocalNode(
  [string]$PidFile,
  [string]$IdentityFile,
  [string]$Script,
  [string]$StdoutFile,
  [string]$StderrFile,
  [hashtable]$Environment,
  [string]$ModeFile = $null,
  [string]$RequestedMode = $null,
  [int]$Port = 0,
  [switch]$RequireFresh
) {
  $tracksMode = -not [string]::IsNullOrWhiteSpace($ModeFile)
  [int]$blockedPid = 0
  $pidMarkerSnapshot = Get-ProcessMarkerFileSnapshot $PidFile
  $identityMarkerSnapshot = Get-ProcessMarkerFileSnapshot $IdentityFile
  $modeMarkerSnapshot = if ($tracksMode) { Get-ProcessMarkerFileSnapshot $ModeFile } else { $null }
  if ($RequireFresh -and ((Test-Path -LiteralPath $PidFile) -or (Test-Path -LiteralPath $IdentityFile))) {
    throw "Process markers appeared after the paired restart; refusing to reuse $Script with an ephemeral Bridge secret."
  }
  if (Test-Path -LiteralPath $PidFile) {
    $oldPid = Read-PersistedProcessId $PidFile
    if ($null -eq $oldPid) {
      Write-Warning "Ignoring malformed PID marker $PidFile."
      if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot)) {
        throw "Could not safely clear malformed process markers for $PidFile; leaving them unchanged."
      }
    } else {
      $oldQuery = Get-ProcessQueryResult $oldPid
      if (-not $oldQuery.Succeeded) {
        throw "Could not query persisted PID $oldPid; leaving its process and markers unchanged. ($($oldQuery.Error))"
      }
      $old = $oldQuery.Process
      $identityFilePresent = Test-Path -LiteralPath $IdentityFile
      $persistedIdentity = Read-PersistedProcessIdentity $IdentityFile
      if (-not $old) {
        if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot)) {
          throw "Could not safely clear stale process markers for PID $oldPid; leaving them unchanged."
        }
      } else {
        $scriptMatches = Test-NodeScriptProcess $old $Script $node
        $portMatches = $Port -le 0 -or (Test-ListeningPortOwner $Port $oldPid)
        $identityMatches = $persistedIdentity -and (Test-PersistedProcessIdentity $old $persistedIdentity)

        if ($identityMatches -and $scriptMatches) {
          if (-not $tracksMode) {
            if ($portMatches) { return $oldPid }
            Stop-ValidatedNode $old $Script $persistedIdentity $node
            if (-not (Remove-PersistedProcessMarkersIfMatch $PidFile $IdentityFile $persistedIdentity)) {
              throw "Stopped PID $oldPid, but its ownership markers changed before cleanup."
            }
          } else {
            $expectedState = Get-ExpectedListenerState $RequestedMode
            if ($portMatches -and (Get-FeishuListenerState) -eq $expectedState) {
              if (-not (Test-ExpectedNodeProcess $oldPid $Script $node $persistedIdentity $Port) -or
                -not (Test-ProcessMarkerFileSnapshot $PidFile $pidMarkerSnapshot) -or
                -not (Test-ProcessMarkerFileSnapshot $IdentityFile $identityMarkerSnapshot) -or
                -not (Test-ProcessMarkerFileSnapshot $ModeFile $modeMarkerSnapshot)) {
                throw "Bridge PID $oldPid or its ownership markers changed during mode validation."
              }
              Set-Content -LiteralPath $ModeFile -Value $RequestedMode -NoNewline
              return $oldPid
            }
            Stop-ValidatedNode $old $Script $persistedIdentity $node
            $additionalFiles = if ([string]::IsNullOrWhiteSpace($ModeFile)) { @() } else { @($ModeFile) }
            $additionalSnapshots = if ($additionalFiles.Count -eq 0) { @() } else { @($modeMarkerSnapshot) }
            if (-not (Remove-PersistedProcessMarkersIfMatch $PidFile $IdentityFile $persistedIdentity $additionalFiles $additionalSnapshots)) {
              throw "Stopped Bridge PID $oldPid, but its ownership markers changed before cleanup."
            }
          }
        } elseif (-not $identityFilePresent -and $scriptMatches -and $portMatches) {
          # A legacy PID-only marker is adopted only after script, port, and mode health checks.
          if (-not $tracksMode) {
            if (Test-Ready 'http://127.0.0.1:47823/api/meta' $oldPid $Port $Script $node) {
              $verifiedOld = Get-VerifiedCurrentNodeProcess $old $Script $Port $node
              if ($verifiedOld) {
                Set-ProcessMarkers $PidFile $IdentityFile $verifiedOld $null $null $pidMarkerSnapshot $identityMarkerSnapshot $null
                return $verifiedOld.ProcessId
              }
            }
            Write-Warning "Could not verify the health and identity of legacy process $oldPid; leaving it running."
            $blockedPid = $oldPid
            if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot)) {
              throw "Could not safely clear legacy process markers for PID $oldPid; leaving them unchanged."
            }
          } else {
            $expectedState = Get-ExpectedListenerState $RequestedMode
            $listenerState = Get-FeishuListenerState
            if ($listenerState -eq $expectedState) {
              $verifiedOld = Get-VerifiedCurrentNodeProcess $old $Script $Port $node
              if ($verifiedOld) {
                Set-ProcessMarkers $PidFile $IdentityFile $verifiedOld $ModeFile $RequestedMode $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot
                return $verifiedOld.ProcessId
              }
            }
            Write-Warning "Could not verify the mode and identity of legacy process $oldPid; leaving it running."
            $blockedPid = $oldPid
            if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot)) {
              throw "Could not safely clear legacy process markers for PID $oldPid; leaving them unchanged."
            }
          }
        } else {
          Write-Warning "Could not verify persisted identity for process $oldPid; leaving it running."
          if ($scriptMatches -and $portMatches) { $blockedPid = $oldPid }
          if (-not (Remove-ProcessMarkerFilesIfUnchanged $PidFile $IdentityFile $ModeFile $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot)) {
            throw "Could not safely clear process markers for PID $oldPid; leaving them unchanged."
          }
        }
      }
    }
  }

  $pidMarkerSnapshot = Get-ProcessMarkerFileSnapshot $PidFile
  $identityMarkerSnapshot = Get-ProcessMarkerFileSnapshot $IdentityFile
  $modeMarkerSnapshot = if ($tracksMode) { Get-ProcessMarkerFileSnapshot $ModeFile } else { $null }

  $existing = Get-CimInstance Win32_Process |
    Where-Object {
      (Test-NodeScriptProcess $_ $Script $node) -and
      ($Port -le 0 -or (Test-ListeningPortOwner $Port $_.ProcessId))
    } |
    Sort-Object CreationDate -Descending |
    Select-Object -First 1
  if ($existing) {
    if ($RequireFresh) {
      throw "A process appeared after the paired restart; refusing to adopt $Script with an ephemeral Bridge secret."
    }
    if ($blockedPid -gt 0 -and [int]$existing.ProcessId -eq $blockedPid) {
      throw "An unverified process is already using port $Port (PID $blockedPid); it was left running. Stop it manually before starting another instance."
    }
    if (-not $tracksMode) {
      if (-not (Test-Ready 'http://127.0.0.1:47823/api/meta' $existing.ProcessId $Port $Script $node)) {
        throw "An unmarked Taskboard process is using port $Port but its health endpoint is not ready (PID $($existing.ProcessId))."
      }
      $verifiedExisting = Get-VerifiedCurrentNodeProcess $existing $Script $Port $node
      if (-not $verifiedExisting) {
        throw "The unmarked Taskboard process changed after its health check; it was not adopted."
      }
      Set-ProcessMarkers $PidFile $IdentityFile $verifiedExisting $null $null $pidMarkerSnapshot $identityMarkerSnapshot $null
      return $verifiedExisting.ProcessId
    }
    $existingState = Get-FeishuListenerState
    $expectedState = Get-ExpectedListenerState $RequestedMode
    if ($existingState -eq $expectedState) {
      $verifiedExisting = Get-VerifiedCurrentNodeProcess $existing $Script $Port $node
      if (-not $verifiedExisting) {
        throw "The unmarked Feishu Bridge process changed after its health check; it was not adopted."
      }
      Set-ProcessMarkers $PidFile $IdentityFile $verifiedExisting $ModeFile $RequestedMode $pidMarkerSnapshot $identityMarkerSnapshot $modeMarkerSnapshot
      return $verifiedExisting.ProcessId
    }
    throw "A Feishu Bridge process is already running without a matching runtime ownership marker (state: $existingState). Stop it before starting a different mode."
  }
  $arguments = @(
    $launcher,
    '--script', $Script,
    '--cwd', (Split-Path -Parent $Script),
    '--pid-file', $PidFile,
    '--stdout', $StdoutFile,
    '--stderr', $StderrFile
  )
  $launchResult = Invoke-DetachedLauncher $node $arguments $Environment
  $launcherOutput = @($launchResult.Output)
  $launcherExitCode = $launchResult.ExitCode
  $launchedPid = $null
  foreach ($line in $launcherOutput) {
    $parsedPid = 0
    if ([int]::TryParse(([string]$line).Trim(), [ref]$parsedPid) -and $parsedPid -gt 0) {
      $launchedPid = $parsedPid
    }
  }
  if ($null -eq $launchedPid -and (Test-Path -LiteralPath $PidFile)) {
    $launchedPid = Read-PersistedProcessId $PidFile
  }
  $startedEntry = $null
  if ($null -ne $launchedPid) {
    $startedEntry = @{
      Pid = [int]$launchedPid
      Script = $Script
      PidFile = $PidFile
      IdentityFile = $IdentityFile
      ModeFile = $ModeFile
      Node = $node
      CreationDate = $null
      ModeSnapshot = $null
    }
    $startedNodes.Add($startedEntry) | Out-Null
  }
  if ($launcherExitCode -ne 0) { throw "Could not start process for $Script" }
  if ($null -eq $launchedPid) { throw "Detached launcher did not return a PID for $Script" }
  $deadline = (Get-Date).AddSeconds(15)
  do {
    $candidate = Get-CimInstance Win32_Process -Filter "ProcessId=$launchedPid" -ErrorAction SilentlyContinue
    if ($candidate) {
      if (-not (Test-NodeScriptProcess $candidate $Script $node)) {
        throw "Detached launcher PID $launchedPid does not match $Script"
      }
      $creationTicks = Get-ProcessCreationTicks $candidate
      if ($null -eq $creationTicks) { throw "Could not read creation time for PID $launchedPid" }
      $startedEntry.CreationDate = $creationTicks
      $launchPidSnapshot = Get-ProcessMarkerFileSnapshot $PidFile
      $launchIdentitySnapshot = Get-ProcessMarkerFileSnapshot $IdentityFile
      $launchModeSnapshot = if ($tracksMode) { Get-ProcessMarkerFileSnapshot $ModeFile } else { $null }
      Set-ProcessMarkers $PidFile $IdentityFile $candidate $ModeFile $RequestedMode $launchPidSnapshot $launchIdentitySnapshot $launchModeSnapshot
      if ($tracksMode) { $startedEntry.ModeSnapshot = Get-ProcessMarkerFileSnapshot $ModeFile }
      return $launchedPid
    }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw "Could not start $Script"
}

function Stop-StartedNodes {
  foreach ($entry in @($startedNodes)) {
    [int]$startedPid = $entry.Pid
    $nodeQuery = Get-ProcessQueryResult $startedPid
    $removeMarkers = $true
    $expectedIdentity = $null
    if (-not $nodeQuery.Succeeded) {
      Write-Warning "Could not query started process $startedPid; leaving it and its markers unchanged. ($($nodeQuery.Error))"
      continue
    }
    $node = $nodeQuery.Process
    if ($node) {
      if (-not (Test-StartedNodeIdentity $node $entry)) {
        Write-Warning "Could not verify identity of started process $startedPid; leaving the current PID owner running."
      } else {
        try {
          $expectedIdentity = New-PersistedProcessIdentity $node
          if ($null -eq $expectedIdentity) { throw 'Could not read the started process identity.' }
          Stop-ValidatedNode $node $entry.Script $expectedIdentity $entry.Node
        } catch {
          Write-Warning "Could not clean up started process $startedPid."
          $removeMarkers = $false
        }
      }
    }
    if ($removeMarkers) {
      if ($null -eq $expectedIdentity -and $null -ne $entry.CreationDate) {
        $expectedIdentity = [pscustomobject]@{
          Version = 1
          Pid = $startedPid
          CreationTicks = [long]$entry.CreationDate
        }
      }
      if ($expectedIdentity) {
        try {
          Remove-StartedMarkers $entry $expectedIdentity
        } catch {
          Write-Warning "Could not remove markers for started process $startedPid; continuing cleanup."
        }
      }
    }
  }
}

function Wait-FeishuReady(
  [int]$BridgePid,
  [string]$BridgeScript,
  [string]$ExpectedExecutable,
  [object]$ExpectedIdentity
) {
  $deadline = (Get-Date).AddSeconds(30)
  $lastState = 'unavailable'
  do {
    if (-not (Test-ExpectedNodeProcess $BridgePid $BridgeScript $ExpectedExecutable $ExpectedIdentity 47824)) {
      $bridgeProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$BridgePid" -ErrorAction SilentlyContinue
      if (-not $bridgeProcess) {
      throw 'Feishu Bridge exited before the SDK-managed listener became ready. Check .runtime\logs\bridge.stderr.log.'
      }
      throw 'Feishu Bridge PID no longer matches the expected process. Check .runtime\logs\bridge.stderr.log.'
    }
    try {
      $health = Invoke-RestMethod -Method Get -Uri 'http://127.0.0.1:47824/health' -TimeoutSec 2
      $lastState = if ($health.feishuListener -and $health.feishuListener.state) {
        [string]$health.feishuListener.state
      } else {
        'unknown'
      }
    } catch {
      $lastState = 'unavailable'
    }
    if ($lastState -eq 'sdk_managed') {
      if (Test-ExpectedNodeProcess $BridgePid $BridgeScript $ExpectedExecutable $ExpectedIdentity 47824) { return }
      throw 'Feishu Bridge process changed after the health response. Check .runtime\logs\bridge.stderr.log.'
    }
    if ($lastState -eq 'error') {
      throw 'Feishu listener failed to start. Check .runtime\logs\bridge.stderr.log.'
    }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw "Feishu listener did not become SDK-managed within 30 seconds (state: $lastState). Check .runtime\logs\bridge.stderr.log."
}

# True only when both services are the exact processes recorded in the runtime
# markers, both health endpoints answer, and the Bridge runs in the requested mode.
# Any doubt returns $false so the normal (safe) start path runs instead.
function Test-RunningStackHealthy([string]$TaskboardScript, [string]$BridgeScript, [string]$RequestedMode) {
  try {
    $tbPid = Read-PersistedProcessId $taskboardPidFile
    $tbIdentity = Read-PersistedProcessIdentity $taskboardIdentityFile
    $brPid = Read-PersistedProcessId $bridgePidFile
    $brIdentity = Read-PersistedProcessIdentity $bridgeIdentityFile
    if ($null -eq $tbPid -or $null -eq $brPid -or -not $tbIdentity -or -not $brIdentity) { return $false }
    if ([int]$tbIdentity.Pid -ne [int]$tbPid -or [int]$brIdentity.Pid -ne [int]$brPid) { return $false }
    if (-not (Test-Path -LiteralPath $bridgeModeFile -PathType Leaf)) { return $false }
    if ((Get-Content -LiteralPath $bridgeModeFile -Raw).Trim() -ne $RequestedMode) { return $false }
    if (-not (Test-Ready 'http://127.0.0.1:47823/api/meta' $tbPid 47823 $TaskboardScript $node $tbIdentity)) { return $false }
    if (-not (Test-Ready 'http://127.0.0.1:47824/health' $brPid 47824 $BridgeScript $node $brIdentity)) { return $false }
    if ((Get-FeishuListenerState) -ne (Get-ExpectedListenerState $RequestedMode)) { return $false }
    return $true
  } catch {
    return $false
  }
}

$startupMutex = New-Object System.Threading.Mutex($false, 'Local\CodexFeishuTaskboardLifecycle')
$startupMutexAcquired = $false
try {
  try {
    $startupMutexAcquired = $startupMutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $startupMutexAcquired = $true
  }
  if (-not $startupMutexAcquired) { throw 'Another Taskboard startup is already in progress.' }

  $taskboardScript = Join-Path $taskboardRoot 'server\index.mjs'
  $bridgeScript = Join-Path $root 'src\index.mjs'
  $bridgeMode = if ($EnableFeishu) { 'enabled' } else { 'disabled' }

  # Clicking the start button while the stack is already healthy must not trigger
  # the ephemeral-secret paired restart (stop both, start both). Reuse the verified
  # running pair and exit successfully instead.
  if (Test-RunningStackHealthy $taskboardScript $bridgeScript $bridgeMode) {
    Write-Host "Taskboard is already running: http://127.0.0.1:47823 (PID $(Read-PersistedProcessId $taskboardPidFile))"
    Write-Host "Feishu Bridge is already running: http://127.0.0.1:47824 (PID $(Read-PersistedProcessId $bridgePidFile))"
    Write-Host 'Nothing was restarted. To load new code, click Stop first, then Start.'
    try { Start-Process 'http://127.0.0.1:47823' } catch {}
    return
  }

  Build-TaskboardWeb $taskboardRoot
  $taskboardWebEntry = Join-Path $taskboardRoot 'dist\web\index.html'
  if (-not (Test-Path -LiteralPath $taskboardWebEntry -PathType Leaf)) {
    throw "Taskboard web build completed without producing dist\web\index.html: $taskboardRoot"
  }

  $useEphemeralBridgeSecret = [string]::IsNullOrWhiteSpace([string]$env:CODEX_FEISHU_BRIDGE_SECRET)
  if ($useEphemeralBridgeSecret) {
    Stop-ExistingLocalNodeForEphemeralSecret 'Taskboard' $taskboardPidFile $taskboardIdentityFile $taskboardScript $null 47823
    Stop-ExistingLocalNodeForEphemeralSecret 'Feishu Bridge' $bridgePidFile $bridgeIdentityFile $bridgeScript $bridgeModeFile 47824
    # The old processes are gone, but Windows can keep the listening sockets for a
    # moment. Starting before they are released caused EADDRINUSE and a 15 s
    # "Taskboard is not ready" failure; wait and name any remaining owner instead.
    Assert-PortReleased 'Taskboard' 47823 10
    Assert-PortReleased 'Feishu Bridge' 47824 10
  }
  $taskboardBridgeSecret = New-BridgeSecret

  $taskboardPid = Start-LocalNode $taskboardPidFile $taskboardIdentityFile $taskboardScript $taskboardStdout $taskboardStderr @{
    CODEX_TASKBOARD_HOST = '127.0.0.1'
    CODEX_TASKBOARD_PORT = '47823'
    CODEX_TASKBOARD_DATA_DIR = $taskboardData
    CODEX_EXECUTABLE = $codexExecutable
    CODEX_FEISHU_PACKAGES_PATH = $packageRegistry
    CODEX_FEISHU_BRIDGE_SECRET = $taskboardBridgeSecret
  } $null $null 47823 -RequireFresh:$useEphemeralBridgeSecret
  $taskboardIdentity = Read-PersistedProcessIdentity $taskboardIdentityFile
  if (-not $taskboardIdentity) { throw 'Taskboard process identity marker is missing or invalid after startup.' }
  Wait-Ready 'Taskboard' 'http://127.0.0.1:47823/api/meta' $taskboardPid 47823 $taskboardScript $node $taskboardIdentity

  $bridgeEnvironment = @{
    BRIDGE_CONFIG = $config
    CODEX_FEISHU_PACKAGES_PATH = $packageRegistry
    CODEX_FEISHU_BRIDGE_SECRET = $taskboardBridgeSecret
    # The Bridge reads an app bound from Taskboard local settings in this directory and
    # only falls back to .env.local when nothing was saved there.
    CODEX_TASKBOARD_DATA_DIR = $taskboardData
  }
  if ($EnableFeishu) {
    $bridgeEnvironment.FEISHU_LISTENER_ENABLED = '1'
  }
  $bridgePid = Start-LocalNode $bridgePidFile $bridgeIdentityFile $bridgeScript $bridgeStdout $bridgeStderr $bridgeEnvironment $bridgeModeFile $bridgeMode 47824 -RequireFresh:$useEphemeralBridgeSecret
  $bridgeIdentity = Read-PersistedProcessIdentity $bridgeIdentityFile
  if (-not $bridgeIdentity) { throw 'Bridge process identity marker is missing or invalid after startup.' }
  Wait-Ready 'Feishu Bridge' 'http://127.0.0.1:47824/health' $bridgePid 47824 $bridgeScript $node $bridgeIdentity
  if ($EnableFeishu) { Wait-FeishuReady $bridgePid $bridgeScript $node $bridgeIdentity }

  Write-Host "Taskboard root: $taskboardRoot"
  Write-Host "Taskboard started: http://127.0.0.1:47823 (PID $taskboardPid)"
  Write-Host "Feishu Bridge started: http://127.0.0.1:47824 (PID $bridgePid)"
  if ($EnableFeishu) {
    Write-Host 'Feishu WebSocket listener is SDK-managed.'
  } else {
    # Without -EnableFeishu real Feishu edits never reach the Bridge, and nothing
    # else complains, so say it loudly at the only moment the operator is looking.
    Write-Warning 'Feishu listener is DISABLED: real Feishu table changes will NOT create tasks. For production restart with .\scripts\start-local.ps1 -EnableFeishu (the root start .bat already does this).'
  }
  try {
    Start-Process 'http://127.0.0.1:47823'
  } catch {
    Write-Warning 'Could not open the Taskboard browser automatically; the services are still running.'
  }
} catch {
  Stop-StartedNodes
  throw
} finally {
  if ($startupMutexAcquired) {
    try { $startupMutex.ReleaseMutex() } catch {}
  }
  $startupMutex.Dispose()
}
