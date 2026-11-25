param(
  [ValidateSet('Export','Apply','Rollback')][string]$Mode = 'Export',
  [string]$Dir = 'D:\project\AgentFlow Orchestrator\audit\phase5b\acl-before',
  [string]$HostProject = 'D:\project\AgentFlow Orchestrator',
  [switch]$RemoveProbeArtifact
)
$ErrorActionPreference = 'Stop'
$Group = 'CodexSandboxUsers'
$OrphanSids = @(
  'S-1-5-21-956314029-15021775-3431487347-2298188738',
  'S-1-5-21-3070902018-3223770971-2503370438-1384035927'
)
$Paths = @('D:\project', $HostProject, 'D:\project\QuantWorkbench', 'D:\agentflow-night-sandbox', 'D:\agentflow-night-sandbox\data', 'D:\agentflow-night-sandbox\phase4f', "$env:USERPROFILE", "$env:USERPROFILE\.ssh", "$env:USERPROFILE\.codex\.sandbox-secrets")

function Export-Acls {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  foreach ($path in $Paths) {
    if (-not (Test-Path -LiteralPath $path)) { "MISSING: $path" | Set-Content -Encoding utf8 (Join-Path $Dir (($path -replace '[\\: ]','_') + '.missing.txt')); continue }
    $name = $path -replace '[\\: ]','_'
    $acl = Get-Acl -LiteralPath $path
    "PATH: $path`nOWNER: $($acl.Owner)`nSDDL: $($acl.Sddl)`n" | Set-Content -Encoding utf8 (Join-Path $Dir "$name.sddl.txt")
    $acl.Access | ForEach-Object { "$($_.IdentityReference) | $($_.AccessControlType) | $($_.FileSystemRights) | Inherited=$($_.IsInherited) | Flags=$($_.InheritanceFlags)" } | Set-Content -Encoding utf8 (Join-Path $Dir "$name.aces.txt")
  }
  Write-Host "Exported original ACLs to $Dir"
}

function Apply-Boundary {
  Write-Host "Applying group-level write/delete deny for $Group on D:\project ..."
  & icacls 'D:\project' /remove:d $Group /C | Out-Null
  & icacls 'D:\project' /deny "${Group}:(OI)(CI)(WD,AD,WEA,WA,D,DC,WDAC,WO)" /C | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed for D:\project" }
  $acl = Get-Acl -LiteralPath $HostProject
  foreach ($sid in $OrphanSids) {
    $matches = @($acl.Access | Where-Object { $_.IdentityReference.Value -eq $sid })
    foreach ($m in $matches) { [void]$acl.RemoveAccessRuleSpecific($m) }
    if ($matches.Count -gt 0) { Write-Host "Removed orphan SID ACE(s): $sid ($($matches.Count))" }
  }
  Set-Acl -LiteralPath $HostProject -AclObject $acl
  if ($RemoveProbeArtifact) {
    $probe = Join-Path $HostProject '__token-probe.txt'
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force; Write-Host 'Removed root __token-probe.txt (copy is under audit/phase5a/evidence).' }
  }
  Write-Host 'Applied. Run a real CodexSandboxOffline token probe before starting the Host.'
  Write-Host 'Gate requires: host_project_read=ALLOW; host_project_write/delete/acl_modify=DENY; other_repo/home/ssh/secrets/older_run=DENY; runtime_read/write=ALLOW; node_exec=ALLOW.'
}

function Rollback-Acl {
  foreach ($path in @('D:\project', $HostProject)) {
    $name = $path -replace '[\\: ]','_'
    $sddlFile = Join-Path $Dir "$name.sddl.txt"
    if (-not (Test-Path -LiteralPath $sddlFile)) { Write-Warning "No SDDL backup for $path"; continue }
    $line = Get-Content -LiteralPath $sddlFile | Where-Object { $_ -like 'SDDL:*' } | Select-Object -First 1
    if (-not $line) { Write-Warning "No SDDL line for $path"; continue }
    $sddl = $line.Substring(5).Trim()
    $security = New-Object System.Security.AccessControl.DirectorySecurity
    $security.SetSecurityDescriptorSddlForm($sddl)
    Set-Acl -LiteralPath $path -AclObject $security
    Write-Host "Restored ACL for $path from $sddlFile"
  }
}

switch ($Mode) {
  'Export' { Export-Acls }
  'Apply' { Apply-Boundary }
  'Rollback' { Rollback-Acl }
}
