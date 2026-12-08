param(
  [switch]$RequireFeishu,
  [switch]$DependenciesOnly
)

$ErrorActionPreference = 'Stop'
if ($DependenciesOnly -and $RequireFeishu) {
  throw '-DependenciesOnly cannot be combined with -RequireFeishu.'
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$config = if ($env:BRIDGE_CONFIG) { $env:BRIDGE_CONFIG } else { Join-Path $root 'config\bridge.local.json' }
$packageRegistry = if ($env:CODEX_FEISHU_PACKAGES_PATH) { $env:CODEX_FEISHU_PACKAGES_PATH } else { Join-Path $root 'config\taskboard-feishu-packages.json' }
$taskboardUrl = 'http://127.0.0.1:47823/api/meta'
$bridgeUrl = 'http://127.0.0.1:47824/health'

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) { $nodeCommand = Get-Command node -ErrorAction SilentlyContinue }
if (-not $nodeCommand) { throw 'Node.js was not found. Install Node.js >= 22.13.' }
$node = $nodeCommand.Source

$nodeVersionOutput = (& $node --version 2>$null).Trim()
if ($LASTEXITCODE -ne 0 -or $nodeVersionOutput -notmatch '^v(\d+)\.(\d+)\.(\d+)$') {
  throw 'Could not determine the Node.js version.'
}
$nodeMajor = [int]$Matches[1]
$nodeMinor = [int]$Matches[2]
if ($nodeMajor -lt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -lt 13)) {
  throw "Node.js >= 22.13 is required (found $nodeVersionOutput)."
}

. (Join-Path $PSScriptRoot 'codex-discovery.ps1')
$codexExecutable = Resolve-CodexExecutable -ExplicitExecutable $env:CODEX_EXECUTABLE
if ([string]::IsNullOrWhiteSpace($codexExecutable)) {
  throw 'A usable Codex CLI was not found. Automatic discovery checked PATH, Codex Desktop CLI directories and npm vendor locations. An existing custom CLI may be supplied with CODEX_EXECUTABLE for this process; it must report a codex-cli version with --version.'
}
if ($DependenciesOnly) {
  Write-Host "Node: $nodeVersionOutput"
  Write-Host 'Codex CLI: ok (--version verified)'
  Write-Host 'Local dependency check passed; services and Feishu were not checked.'
  exit 0
}

if (-not (Test-Path -LiteralPath $config -PathType Leaf)) {
  throw 'Local config is missing. Create config/bridge.local.json from config/bridge.example.json.'
}
if (-not (Test-Path -LiteralPath $packageRegistry -PathType Leaf)) {
  throw 'Auto-Cut package registry is missing. Create config/taskboard-feishu-packages.json from config/autocut-packages.example.json.'
}

$validationCode = @'
import { loadConfig } from './src/config.mjs';
import { loadPackageRegistry } from './src/package-config.mjs';
const config = await loadConfig(process.argv[1]);
const packages = await loadPackageRegistry(process.argv[2], { allowVmInitial: true });
console.log(JSON.stringify({ tables: config.tables.length, packages: Object.keys(packages).length }));
'@
$configSummaryOutput = $null
Push-Location $root
try {
  $configSummaryOutput = & $node --input-type=module -e $validationCode $config $packageRegistry 2>&1
  $configExitCode = $LASTEXITCODE
} finally {
  Pop-Location
}
if ($configExitCode -ne 0) {
  throw 'Local config or package registry failed validation. Check config/bridge.local.json and the configured package registry.'
}
try {
  $configSummary = ($configSummaryOutput -join "`n") | ConvertFrom-Json
} catch {
  throw 'Local config validation returned an unreadable result.'
}

function Get-JsonEndpoint([string]$Name, [string]$Url, [int]$TimeoutSec = 3) {
  try {
    $value = Invoke-RestMethod -Method Get -Uri $Url -TimeoutSec $TimeoutSec
  } catch {
    throw "$Name is unavailable at $Url."
  }
  if ($null -eq $value) { throw "$Name returned an empty response." }
  return $value
}

$taskboard = Get-JsonEndpoint 'Taskboard' $taskboardUrl
# The first Bridge health read after a restart (and after an external state
# change) still does one full validated read of the state file, which grows with
# retained delivery records; allow the same 10 s budget as the state lock.
$bridge = Get-JsonEndpoint 'Bridge' $bridgeUrl 10
if ($bridge.ok -ne $true) { throw 'Bridge health check returned ok=false.' }

$listenerState = if ($bridge.feishuListener -and $bridge.feishuListener.state) {
  [string]$bridge.feishuListener.state
} elseif ($bridge.feishuListener) {
  [string]$bridge.feishuListener
} else {
  'unknown'
}
if ([string]::IsNullOrWhiteSpace($listenerState)) { $listenerState = 'unknown' }
if ($RequireFeishu -and $listenerState -notin @('sdk_managed')) {
  throw "Feishu listener is not SDK-managed (state: $listenerState)."
}

$queue = $bridge.queue
if ($null -eq $queue) {
  throw 'Bridge health queue counters are missing.'
}
function Get-QueueCount([object]$Queue, [string]$Name) {
  $value = $Queue.$Name
  if ($null -eq $value -or $value -is [bool] -or "$value" -notmatch '^\d+$') {
    throw "Bridge health queue counter is invalid: $Name."
  }
  return [int]$value
}
$queuePending = Get-QueueCount $queue 'pending'
$queueProcessing = Get-QueueCount $queue 'processing'
$queueRetryWait = Get-QueueCount $queue 'retryWait'
$queueDeadLetter = Get-QueueCount $queue 'deadLetter'

Write-Host "Node: $nodeVersionOutput"
Write-Host 'Codex CLI: ok (--version verified)'
Write-Host "Config: ok (tables=$($configSummary.tables), packages=$($configSummary.packages))"
Write-Host "Taskboard: ok ($taskboardUrl)"
Write-Host "Bridge: ok ($bridgeUrl)"
if ($RequireFeishu) {
  Write-Host 'Feishu listener: sdk_managed (the installed SDK does not expose a public socket-confirmed state; verify by a test-table event).'
} else {
  Write-Host "Feishu listener: $listenerState"
}
Write-Host "Queue: pending=$queuePending processing=$queueProcessing retryWait=$queueRetryWait deadLetter=$queueDeadLetter"
if (-not $RequireFeishu -and $listenerState -eq 'disabled') {
  Write-Warning 'Feishu listener is DISABLED: real Feishu table changes will NOT create tasks. For production restart with .\scripts\start-local.ps1 -EnableFeishu and check with -RequireFeishu.'
} elseif (-not $RequireFeishu -and $listenerState -ne 'sdk_managed') {
  Write-Warning "Feishu listener is not SDK-managed (state: $listenerState); real Feishu events may not arrive. Check .runtime\logs\bridge.stderr.log and rerun with -RequireFeishu."
}
Write-Host 'Local stack check passed.'
exit 0
