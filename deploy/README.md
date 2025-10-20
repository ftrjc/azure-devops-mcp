OpenShift deployment for Azure DevOps MCP

Prereqs
- Built and pushed an image your cluster can pull
- Logged in to OpenShift CLI (oc login ...) with access to the target project

Artifacts
- deployment.yaml: Deployment (image placeholder replaced by script)
- service.yaml: ClusterIP Service on port 3000
- route.yaml: Optional public Route
- configmap.yaml: Optional config for CORS/host restrictions and other settings
- secret-azure-credentials.yaml: Optional Azure identity secrets for DefaultAzureCredential
- oc-deploy.ps1: PowerShell automation for applying and configuring

Quick start (PowerShell)
```powershell
$NS = "your-project"
$IMG = "your-registry/your-repo/azure-devops-mcp:2.2.1"
$ORG = "your-ado-org"

pwsh ./deploy/oc-deploy.ps1 -Namespace $NS -Image $IMG -Organization $ORG -CreateRoute -Replicas 1 \
  -Authentication env -BaseUrl "https://dev.azure.com" -Domains all
```

What the script does
- Applies ConfigMap and Secret (optional)
- Applies Service (and Route if -CreateRoute)
- Applies Deployment with your image
- Sets container args to include the required organization, transport, bind, and optional flags
- Scales the deployment and waits for rollout

Manual commands (bash)
```bash
oc project your-project
oc apply -f deploy/configmap.yaml
oc apply -f deploy/secret-azure-credentials.yaml
oc apply -f deploy/service.yaml
oc apply -f deploy/route.yaml   # optional

sed "s#IMAGE_PLACEHOLDER#your-registry/your-repo/azure-devops-mcp:2.2.1#g" deploy/deployment.yaml | oc apply -f -

oc set args deployment/azure-devops-mcp -- "your-ado-org" --transport streamable-http --bind 0.0.0.0 \
  --authentication env --baseUrl https://dev.azure.com --domains all

oc scale deployment/azure-devops-mcp --replicas=1
oc rollout status deployment/azure-devops-mcp
```

Configuration options
- Organization (required): first positional arg
- Transport: --transport streamable-http (recommended in cluster)
- Bind: --bind 0.0.0.0
- Base URL: --baseUrl https://dev.azure.com (or your on-prem URL)
- Domains: --domains all or a subset (e.g., repositories builds work)
- Allowed host/origin: --allowedHost and --allowedOrigin for tighter security
- Ignore SSL: --ignoreSslError (only for trusted on-prem testing)
- Authentication:
  - interactive (default): user-flow; not recommended for headless clusters
  - azcli/env: use DefaultAzureCredential/AzureCliCredential inside cluster

Identity
- DefaultAzureCredential options (via Secret or workload identity):
  - AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
- For federated identity, configure your cluster’s service account and AAD app accordingly.

Probes and endpoints
- POST /mcp accepts JSON: { "jsonrpc": "2.0", "id": 1, "method": "capabilities/list" }
- GET /sse and GET /mcp with Accept: text/event-stream provide SSE

