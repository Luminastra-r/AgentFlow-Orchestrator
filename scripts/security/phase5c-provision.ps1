# Phase 5C - Trusted Host / Untrusted Worker principal separation.
#
# Creates a dedicated low-privilege local account (AgentFlowWorker), stages a
# read-only Worker runtime, and applies NTFS ACLs so the Worker can develop only
# inside its own worktrees while the Host source tree, control database, approval
# key and provider keys stay unreadable to it.
#
# Every change is additive and reversible: -Mode Export records the pre-change
# ACLs, -Mode Rollback removes exactly the accounts/rules this script added.
#
# Requires an elevated shell. Run -Mode Verify afterwards from any shell.

param(
  [ValidateSet('Apply', 'Rollback', 'Verify', 'Export')][string]$Mode = 'Verify',
  [string]$WorkerUser = 'AgentFlowWorker',
  [string]$WorkerRoot = 'D:\agentflow-worker',
  [string]$HostProject = 'D:\project\AgentFlow Orchestrator',
  [string]$ProjectParent = 'D:\project',
  [string]$LegacyEvidenceRoot = 'D:\agentflow-night-sandbox',
  [string]$OperatorHome = $env:USERPROFILE,
  [string]$NodeExe = 'C:\Program Files\nodejs\node.exe',
  [string]$DshSource = 'D:\agentflow-night-sandbox\runtime\dsh',
  [string]$PatchSource = 'D:\agentflow-night-sandbox\phase4f\data\acp-egress-modelscope.patch.yml',
  [string]$AuditRoot = 'D:\project\AgentFlow Orchestrator\audit\phase5c',
  [switch]$SkipDshCopy
)

$ErrorActionPreference = 'Stop'
$secretsDir = Join-Path $WorkerRoot 'secrets'
$secretFile = Join-Path $secretsDir 'worker-credential.dpapi'
$homeDir = Join-Path $WorkerRoot 'home'
$runtimeDir = Join-Path $WorkerRoot 'runtime'
$bootstrapDir = Join-Path $runtimeDir 'bootstrap'
$worktreeDir = Join-Path $WorkerRoot 'worktrees'
$jobsDir = Join-Path $homeDir 'jobs'
$aclBeforeDir = Join-Path $AuditRoot 'acl-before'
$aclAfterDir = Join-Path $AuditRoot 'acl-after'
$manifestPath = Join-Path $AuditRoot 'provision-manifest.json'
$secretTool = Join-Path $PSScriptRoot 'worker_secret.py'
$bootstrapSource = Join-Path $PSScriptRoot 'worker-bootstrap.mjs'
$sensitivePaths = @($HostProject, $ProjectParent, $LegacyEvidenceRoot, $OperatorHome, (Join-Path $OperatorHome '.ssh'), (Join-Path $OperatorHome '.codex\.sandbox-secrets'))

function Assert-Admin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'PHASE5C_ELEVATION_REQUIRED: run this script from an elevated PowerShell session'
  }
}

function Get-Python {
  $candidates = @('python', 'python3', 'D:\Program Files\Workbuddy\resources\vendor\python\python.exe')
  foreach ($candidate in $candidates) {
    $command = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  throw 'PHASE5C_PYTHON_MISSING: a Python 3 interpreter is required for DPAPI sealing'
}

function Export-Acls {
  param([string]$Directory)
  New-Item -ItemType Directory -Force -Path $Directory | Out-Null
  foreach ($path in $sensitivePaths) {
    $safe = ($path -replace '[\\: ]', '_')
    if (-not (Test-Path -LiteralPath $path)) {
      "MISSING: $path" | Set-Content -Encoding utf8 (Join-Path $Directory "$safe.missing.txt")
      continue
    }
    $acl = Get-Acl -LiteralPath $path
    "PATH: $path`nOWNER: $($acl.Owner)`nSDDL: $($acl.Sddl)`n" | Set-Content -Encoding utf8 (Join-Path $Directory "$safe.sddl.txt")
    $acl.Access | ForEach-Object {
      "$($_.IdentityReference) | $($_.AccessControlType) | $($_.FileSystemRights) | Inherited=$($_.IsInherited) | Flags=$($_.InheritanceFlags)"
    } | Set-Content -Encoding utf8 (Join-Path $Directory "$safe.aces.txt")
  }
  $leaf = Get-Acl -LiteralPath $WorkerRoot -ErrorAction SilentlyContinue
  if ($leaf) { "SDDL: $($leaf.Sddl)" | Set-Content -Encoding utf8 (Join-Path $Directory 'worker-root.sddl.txt') }
  Write-Host "Exported pre-change ACLs to $Directory"
}

function Ensure-Directory {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType Directory -Force -Path $Path | Out-Null }
}

function Invoke-Icacls {
  param([string[]]$Arguments, [string]$What)
  & icacls @Arguments | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "PHASE5C_ICACLS_FAILED: $What (exit $LASTEXITCODE)" }
}

function Set-WorkerRootAcl {
  # The Worker root is the only tree the Worker may traverse. Inheritance is
  # removed so nothing outside this list can leak in from a parent container.
  Invoke-Icacls @($WorkerRoot, '/inheritance:r') 'disable inheritance'
  Invoke-Icacls @($WorkerRoot, '/grant:r', "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F") 'operator full control'
  Invoke-Icacls @($WorkerRoot, '/grant:r', 'SYSTEM:(OI)(CI)F') 'system full control'
  Invoke-Icacls @($WorkerRoot, '/grant:r', 'BUILTIN\Administrators:(OI)(CI)F') 'administrators full control'
  Invoke-Icacls @($WorkerRoot, '/grant', "${WorkerUser}:(OI)(CI)RX") 'worker traverse/read'
  # The Worker must be able to write inside its own home and worktrees only.
  Invoke-Icacls @($homeDir, '/grant', "${WorkerUser}:(OI)(CI)M") 'worker home modify'
  Invoke-Icacls @($worktreeDir, '/grant', "${WorkerUser}:(OI)(CI)M") 'worker worktree modify'
  Invoke-Icacls @($jobsDir, '/grant', "${WorkerUser}:(OI)(CI)M") 'worker jobs modify'
  # Secrets are explicitly denied even though the parent grants traverse.
  Invoke-Icacls @($secretsDir, '/inheritance:r') 'secrets inheritance'
  Invoke-Icacls @($secretsDir, '/grant:r', "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F") 'secrets operator only'
  Invoke-Icacls @($secretsDir, '/grant:r', 'SYSTEM:(OI)(CI)F') 'secrets system'
  Invoke-Icacls @($secretsDir, '/deny', "${WorkerUser}:(OI)(CI)F") 'secrets worker deny'
}

function Set-SensitiveDenies {
  foreach ($path in $sensitivePaths) {
    if (-not (Test-Path -LiteralPath $path)) { Write-Host "skip missing $path"; continue }
    # Deny wins over any inherited Allow, including BUILTIN\Users.
    & icacls $path /deny "${WorkerUser}:(OI)(CI)F" /C | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "WARN: deny failed for $path" }
    else { Write-Host "denied Worker full control on $path" }
  }
}

function Invoke-Apply {
  Assert-Admin
  $python = Get-Python
  Export-Acls -Directory $aclBeforeDir

  foreach ($directory in @($WorkerRoot, $secretsDir, $homeDir, $runtimeDir, $bootstrapDir, $worktreeDir, $jobsDir)) {
    Ensure-Directory -Path $directory
  }

  $created = $false
  $existing = Get-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "Creating local account $WorkerUser ..."
    $plain = & $python $secretTool generate $secretFile
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($plain)) { throw 'PHASE5C_SECRET_GENERATE_FAILED' }
    $secure = New-Object System.Security.SecureString
    foreach ($character in $plain.Trim().ToCharArray()) { $secure.AppendChar($character) }
    $secure.MakeReadOnly()
    New-LocalUser -Name $WorkerUser -Password $secure -PasswordNeverExpires -AccountNeverExpires `
      -Description 'AgentFlow untrusted DSH worker (no interactive use)' | Out-Null
    $plain = $null; $secure = $null
    $created = $true
  }
  else {
    Write-Host "Reusing existing local account $WorkerUser"
    if (-not (Test-Path -LiteralPath $secretFile)) {
      Write-Host 'Re-sealing a fresh credential for the existing account ...'
      $plain = & $python $secretTool generate $secretFile
      $secure = New-Object System.Security.SecureString
      foreach ($character in $plain.Trim().ToCharArray()) { $secure.AppendChar($character) }
      $secure.MakeReadOnly()
      Set-LocalUser -Name $WorkerUser -Password $secure
      $plain = $null; $secure = $null
    }
  }

  $account = Get-LocalUser -Name $WorkerUser
  $sid = $account.SID.Value
  Write-Host "Worker account SID: $sid"

  # Approval signing key: sealed to the Operator profile and stored under the
  # Worker-denied secrets directory. The plaintext is generated and discarded
  # here; only `approval-cli` can unseal it, and only as this operator.
  $approvalKeyFile = Join-Path $secretsDir 'approval-signing-key.dpapi'
  if (-not (Test-Path -LiteralPath $approvalKeyFile)) {
    $discard = & $python $secretTool generate $approvalKeyFile
    if ($LASTEXITCODE -ne 0) { throw 'PHASE5C_APPROVAL_KEY_GENERATE_FAILED' }
    $discard = $null
    Write-Host "Sealed approval signing key at $approvalKeyFile"
  }
  else { Write-Host "Reusing sealed approval signing key at $approvalKeyFile" }

  # Never grant the Worker administrative rights.
  $adminGroup = Get-LocalGroup -SID 'S-1-5-32-544'
  $admins = @(Get-LocalGroupMember -Group $adminGroup.Name -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  if ($admins -contains "$($env:COMPUTERNAME)\$WorkerUser") {
    throw 'PHASE5C_WORKER_IS_ADMIN: the worker account must not be a local administrator'
  }

  if (-not $SkipDshCopy) {
    if (Test-Path -LiteralPath $DshSource) {
      Write-Host "Staging read-only DSH runtime from $DshSource ..."
      $target = Join-Path $runtimeDir 'dsh'
      Ensure-Directory -Path $target
      & robocopy $DshSource $target /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "PHASE5C_DSH_COPY_FAILED: robocopy exit $LASTEXITCODE" }
    }
    else { Write-Host "WARN: DSH source not found at $DshSource; Worker runtime not staged" }
  }

  Copy-Item -LiteralPath $bootstrapSource -Destination (Join-Path $bootstrapDir 'worker-bootstrap.mjs') -Force
  Copy-Item -LiteralPath $secretTool -Destination (Join-Path $bootstrapDir 'worker_secret.py') -Force

  # The DSH overlay must be readable by the Worker, but the directory it was
  # authored in is denied to the Worker. Stage a copy into the Worker runtime and
  # let the Host verify its hash before every spawn.
  if (Test-Path -LiteralPath $PatchSource) {
    $patchDir = Join-Path $runtimeDir 'patches'
    Ensure-Directory -Path $patchDir
    Copy-Item -LiteralPath $PatchSource -Destination (Join-Path $patchDir (Split-Path $PatchSource -Leaf)) -Force
    Write-Host "Staged DSH overlay at $patchDir"
  }
  else { Write-Host "WARN: overlay not found at $PatchSource; the Worker will not have a DSH patch" }

  Set-WorkerRootAcl
  Set-SensitiveDenies

  New-Item -ItemType Directory -Force -Path $aclAfterDir | Out-Null
  foreach ($path in @($WorkerRoot, $secretsDir, $runtimeDir, $worktreeDir, $HostProject)) {
    $safe = ($path -replace '[\\: ]', '_')
    $acl = Get-Acl -LiteralPath $path
    "PATH: $path`nOWNER: $($acl.Owner)`nSDDL: $($acl.Sddl)`n" | Set-Content -Encoding utf8 (Join-Path $aclAfterDir "$safe.sddl.txt")
  }

  $manifest = [ordered]@{
    phase = '5C'
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    workerUser = $WorkerUser
    workerSid = $sid
    accountCreated = $created
    workerRoot = $WorkerRoot
    secretFile = $secretFile
    bootstrap = (Join-Path $bootstrapDir 'worker-bootstrap.mjs')
    dshRuntime = (Join-Path $runtimeDir 'dsh')
    nodeExe = $NodeExe
    deniedPaths = $sensitivePaths
    hostProject = $HostProject
    aclBefore = $aclBeforeDir
    aclAfter = $aclAfterDir
  }
  $manifest | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8 $manifestPath
  Write-Host "Wrote $manifestPath"
  Write-Host 'PHASE5C_PROVISION_APPLIED'
}

function Invoke-Rollback {
  Assert-Admin
  foreach ($path in $sensitivePaths) {
    if (-not (Test-Path -LiteralPath $path)) { continue }
    & icacls $path /remove:d $WorkerUser /C | Out-Null
  }
  if (Test-Path -LiteralPath $WorkerRoot) {
    & icacls $WorkerRoot /remove:d $WorkerUser /T /C | Out-Null
  }
  $existing = Get-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Host "Removing local account $WorkerUser ..."
    Remove-LocalUser -Name $WorkerUser
  }
  Write-Host "Worker account and deny rules removed. Staged files remain at $WorkerRoot (delete manually if unwanted)."
  Write-Host 'PHASE5C_PROVISION_ROLLED_BACK'
}

function Invoke-Verify {
  $result = [ordered]@{ phase = '5C'; checkedAt = (Get-Date).ToUniversalTime().ToString('o') }
  $account = Get-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
  $result.accountExists = [bool]$account
  if ($account) { $result.workerSid = $account.SID.Value; $result.enabled = $account.Enabled }
  $result.workerRoot = Test-Path -LiteralPath $WorkerRoot
  $result.secretSealed = Test-Path -LiteralPath $secretFile
  $result.bootstrapStaged = Test-Path -LiteralPath (Join-Path $bootstrapDir 'worker-bootstrap.mjs')
  $result.dshStaged = Test-Path -LiteralPath (Join-Path $runtimeDir 'dsh')
  $result.nodeExe = Test-Path -LiteralPath $NodeExe
  $denies = @()
  foreach ($path in $sensitivePaths) {
    if (-not (Test-Path -LiteralPath $path)) { continue }
    $acl = Get-Acl -LiteralPath $path
    $match = @($acl.Access | Where-Object { $_.IdentityReference.Value -match [regex]::Escape($WorkerUser) -and $_.AccessControlType -eq 'Deny' })
    $denies += [ordered]@{ path = $path; denyAces = $match.Count }
  }
  $result.denyRules = $denies
  $result | ConvertTo-Json -Depth 6
}

switch ($Mode) {
  'Export' { Assert-Admin; Export-Acls -Directory $aclBeforeDir }
  'Apply' { Invoke-Apply }
  'Rollback' { Invoke-Rollback }
  'Verify' { Invoke-Verify }
}
