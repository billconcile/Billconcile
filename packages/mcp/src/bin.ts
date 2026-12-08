#!/usr/bin/env node
/**
 * billconcile-mcp: the read-only MCP server over stdio.
 *
 *   billconcile-mcp --report report.json                    findings from a report file
 *   BILLCONCILE_HUB_URL=... BILLCONCILE_HUB_TOKEN=bck_... billconcile-mcp --hub    findings from the hub
 *
 * BILLCONCILE_HUB_TIMEOUT_MS (default 30000) limits each request to the hub, to the end of its answer;
 * BILLCONCILE_HUB_MAX_RESPONSE_BYTES (default 64 MiB) limits the size of an answer.
 *
 * Stdout carries the protocol; messages for people go to stderr. The token is never printed.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, hubOptionsFromEnv, hubSource, reportSource, type FindingSource } from './index.js';

function sourceFrom(argv: string[], env: NodeJS.ProcessEnv): FindingSource {
  const at = argv.indexOf('--report');
  if (at >= 0) {
    const path = argv[at + 1];
    if (!path) throw new Error('--report needs a file: --report report.json');
    return reportSource(path);
  }
  if (argv.includes('--hub')) return hubSource(env.BILLCONCILE_HUB_URL ?? '', (env.BILLCONCILE_HUB_TOKEN ?? '').trim(), undefined, hubOptionsFromEnv(env));
  throw new Error('Usage: billconcile-mcp --report report.json, or billconcile-mcp --hub with BILLCONCILE_HUB_URL and BILLCONCILE_HUB_TOKEN set');
}

try {
  const source = sourceFrom(process.argv.slice(2), process.env);
  await createServer(source).connect(new StdioServerTransport());
  process.stderr.write(`Billconcile MCP server (read-only) serving ${source.describe()}\n`);
} catch (err) {
  process.stderr.write(`billconcile-mcp: ${(err as Error).message}\n`);
  process.exit(2);
}
