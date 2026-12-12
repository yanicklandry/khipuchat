// The remote MCP agent's label and file paths, shared by its installer
// (`khipu setup-mcp-http`) and `khipu doctor`. Native-free: importing this
// module never loads the SQLite module, so the doctor can read it under any Node.
import path from 'node:path'

export const MCP_HTTP_AGENT_LABEL = 'com.khipuchat.mcp-http'

export interface McpHttpAgentPaths {
  readonly projectRoot: string
  readonly nodePath: string
  readonly khipuBin: string
  readonly tsxPackageDir: string
  readonly envFile: string
  readonly plistPath: string
  readonly logPath: string
  readonly rotatedLogPath: string
}

export function resolveMcpHttpAgentPaths(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
}): McpHttpAgentPaths {
  const { projectRoot, homeDir, nodePath } = input
  const logPath = path.join(homeDir, 'Library', 'Logs', 'khipuchat-mcp-http.log')
  return {
    projectRoot,
    nodePath,
    khipuBin: path.join(projectRoot, 'bin', 'khipu'),
    tsxPackageDir: path.join(projectRoot, 'node_modules', 'tsx'),
    envFile: path.join(projectRoot, '.env'),
    plistPath: path.join(homeDir, 'Library', 'LaunchAgents', `${MCP_HTTP_AGENT_LABEL}.plist`),
    logPath,
    rotatedLogPath: `${logPath}.1`,
  }
}
