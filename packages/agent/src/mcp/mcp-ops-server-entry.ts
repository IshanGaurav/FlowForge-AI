import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createFlowForgeOpsMcpServer } from './mcp-ops-server';

async function main(): Promise<void> {
  const server = createFlowForgeOpsMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`flowforge-ops MCP server failed: ${String(err)}\n`);
  process.exit(1);
});
