# Frequently Asked Questions

Before you get started, ensure you follow the steps in the `README.md` file. This will help you get up and running and connected to your Azure DevOps organization.

## Does the MCP Server support both Azure DevOps Services and on-premises deployments?

Currently, the MCP Server supports only Azure DevOps Services. Several required API endpoints are not yet available for on-premises deployments. Additionally, focusing on Azure DevOps Services during the public preview makes it easier to debug and deliver fixes.

## Can I connect to more than one organization at a time?

No, you can connect to only one organization at a time. However, you can switch organizations as needed.

## Can I set a default project instead of fetching the list every time?

Currently, you need to fetch the list of projects so the LLM has context about the project name or ID. We plan to improve this experience in the future by leveraging prompts. In the meantime, you can set a default project name in your `copilot-instructions.md` file.

## Are PATs supported?

Yes. When using the HTTP transport, you can pass an Azure DevOps Personal Access Token (PAT) via the `Authorization` header. Use either `Authorization: Token <PAT>` (recommended) or a Basic header where the username is empty and the password is the PAT (the server will normalize it). For stdio mode, the server uses OAuth/AzCLI/env credentials instead.

## Is there a remote supported version of the MCP Server?

Yes. In addition to stdio, the server supports Streamable HTTP and SSE transports. Start the server with `--transport streamable-http` to expose `POST /mcp` and `GET /sse` endpoints. The SSE endpoint (`GET /sse`) stays open and streams server-sent events as required by the MCP spec. Use `--allowedHost` and `--allowedOrigin` as needed for security.
