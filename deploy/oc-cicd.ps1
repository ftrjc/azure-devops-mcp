Param(
  [Parameter(Mandatory=$true)][string]$Namespace,
  [Parameter(Mandatory=$true)][string]$Organization,
  [string]$Authentication,
  [string]$Tenant,
  [string]$BaseUrl = "https://dev.azure.com",
  [string[]]$Domains = @("all"),
  [string]$Transport = "streamable-http",
  [string]$Bind = "0.0.0.0",
  [switch]$UseDeploymentConfig,
  [switch]$CreateRoute,
  [int]$Replicas = 1
)

function Exec([string]$cmd) {
  Write-Host "=> $cmd"
  $oldPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Stop'
  try { iex $cmd } finally { $ErrorActionPreference = $oldPreference }
}

Write-Host "Using namespace: $Namespace"
Exec "oc project $Namespace"

# Create webhook secrets if not present (placeholders; replace if using GitHub/Git triggers)
if (-not (oc get secret github-webhook-secret -o name 2>$null)) { Exec "oc create secret generic github-webhook-secret --from-literal=WebHookSecretKey=dummy" }
if (-not (oc get secret generic-webhook-secret -o name 2>$null)) { Exec "oc create secret generic generic-webhook-secret --from-literal=WebHookSecretKey=dummy" }

# Create or update ImageStream and BuildConfig
Exec "oc apply -f ./deploy/imagestream.yaml"
Exec "oc apply -f ./deploy/buildconfig.yaml"

# Start a build from Git (multi-tenant branch) and follow logs
Exec "oc start-build mcp-azure-devops --follow --wait"

# Apply shared objects
Exec "oc apply -f ./deploy/configmap.yaml"
Exec "oc apply -f ./deploy/secret-azure-credentials.yaml"
Exec "oc apply -f ./deploy/service.yaml"
if ($CreateRoute) { Exec "oc apply -f ./deploy/route.yaml" }

# Choose between native Deployment (k8s) or DeploymentConfig (OpenShift)
if ($UseDeploymentConfig) {
  Exec "oc apply -f ./deploy/deploymentconfig.yaml"
  # Set args on DC pod template
  $args = @('"' + $Organization + '"')
  if ($Authentication) { $args += '--authentication'; $args += $Authentication }
  if ($Tenant) { $args += '--tenant'; $args += $Tenant }
  if ($BaseUrl) { $args += '--baseUrl'; $args += $BaseUrl }
  if ($Domains) { $args += '--domains'; $args += $Domains }
  if ($Transport) { $args += '--transport'; $args += $Transport }
  if ($Bind) { $args += '--bind'; $args += $Bind }
  $argsJoined = ($args -join ' ')
  Exec ("oc set args dc/mcp-azure-devops-dc -- " + $argsJoined)
  Exec "oc scale dc/mcp-azure-devops-dc --replicas=$Replicas"
  Exec "oc rollout status dc/mcp-azure-devops-dc"
}
else {
  # Use standard Deployment manifest wired to ImageStreamTag via local lookup or tag reference
  # Patch deployment image to point to the internal ImageStreamTag
  $imageRef = (oc get istag mcp-azure-devops:latest -o jsonpath='{.image.dockerImageReference}')
  if (-not $imageRef) { throw "ImageStreamTag not found. Ensure the build finished successfully." }

  # Create or update deployment manifest referencing local image (IMAGE_PLACEHOLDER swapped)
  $tmp = New-TemporaryFile
  (Get-Content ./deploy/deployment.yaml) -replace 'IMAGE_PLACEHOLDER', $imageRef | Set-Content $tmp
  Exec "oc apply -f $tmp"
  Remove-Item $tmp -Force

  # Set required args
  $args = @('"' + $Organization + '"')
  if ($Authentication) { $args += '--authentication'; $args += $Authentication }
  if ($Tenant) { $args += '--tenant'; $args += $Tenant }
  if ($BaseUrl) { $args += '--baseUrl'; $args += $BaseUrl }
  if ($Domains) { $args += '--domains'; $args += $Domains }
  if ($Transport) { $args += '--transport'; $args += $Transport }
  if ($Bind) { $args += '--bind'; $args += $Bind }
  $argsJoined = ($args -join ' ')
  Exec ("oc set args deployment/mcp-azure-devops -- " + $argsJoined)

  Exec "oc scale deployment/mcp-azure-devops --replicas=$Replicas"
  Exec "oc rollout status deployment/mcp-azure-devops"
}

Write-Host "CI/CD pipeline completed."

