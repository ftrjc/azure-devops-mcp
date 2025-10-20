Param(
  [Parameter(Mandatory=$true)][string]$Namespace,
  [Parameter(Mandatory=$true)][string]$Image,
  [Parameter(Mandatory=$true)][string]$Organization,
  [string]$Transport = "streamable-http",
  [string]$Bind = "0.0.0.0",
  [string]$Authentication,
  [string]$Tenant,
  [string]$BaseUrl,
  [string[]]$Domains,
  [string[]]$AllowedHost,
  [string[]]$AllowedOrigin,
  [switch]$IgnoreSslError,
  [switch]$CreateRoute,
  [int]$Replicas = 1
)

function Exec([string]$cmd) {
  Write-Host "=> $cmd"
  $oldPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Stop'
  try {
    iex $cmd
  } finally {
    $ErrorActionPreference = $oldPreference
  }
}

Write-Host "Using namespace: $Namespace"
Exec "oc project $Namespace"

# Create or update config/secret
Exec "oc apply -f ./deploy/configmap.yaml"
Exec "oc apply -f ./deploy/secret-azure-credentials.yaml"

# Apply service and (optionally) route first
Exec "oc apply -f ./deploy/service.yaml"
if ($CreateRoute) {
  Exec "oc apply -f ./deploy/route.yaml"
}

# Prepare deployment with image placeholder replaced
$tmp = New-TemporaryFile
(Get-Content ./deploy/deployment.yaml) -replace 'IMAGE_PLACEHOLDER', $Image | Set-Content $tmp
Exec "oc apply -f $tmp"
Remove-Item $tmp -Force

function BuildArgs() {
  $argsList = @()
  $argsList += '"' + $Organization + '"'
  if ($Authentication) { $argsList += "--authentication"; $argsList += $Authentication }
  if ($Tenant) { $argsList += "--tenant"; $argsList += $Tenant }
  if ($BaseUrl) { $argsList += "--baseUrl"; $argsList += $BaseUrl }
  if ($Domains) {
    $argsList += "--domains"
    $argsList += $Domains
  }
  if ($Transport) { $argsList += "--transport"; $argsList += $Transport }
  if ($Bind) { $argsList += "--bind"; $argsList += $Bind }
  if ($AllowedHost) {
    $argsList += "--allowedHost"
    $argsList += $AllowedHost
  }
  if ($AllowedOrigin) {
    $argsList += "--allowedOrigin"
    $argsList += $AllowedOrigin
  }
  if ($IgnoreSslError) { $argsList += "--ignoreSslError" }
  return ($argsList -join ' ')
}

$finalArgs = BuildArgs
Exec ("oc set args deployment/mcp-azure-devops -- " + $finalArgs)

# Scale up
Exec "oc scale deployment/mcp-azure-devops --replicas=$Replicas"

Write-Host "Deployment initiated. Check rollout status:"
Exec "oc rollout status deployment/mcp-azure-devops"

Write-Host "Done."

