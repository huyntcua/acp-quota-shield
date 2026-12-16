// Loopback HTTP MCP server (127.0.0.1 with random secret route) plus an inline
// stdio-to-HTTP bridge for ACP agents that only support stdio MCP servers.
// Zero external dependencies.
import crypto from 'node:crypto';
import http from 'node:http';
import { toToolJsonSchema, validateToolArgs } from './schema.mjs';

const LIMIT = 8 * 1024 * 1024;

export const mcpToolSpecs = (tools, { alwaysLoad = false } = {}) =>
  (tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    inputSchema: toToolJsonSchema(t.inputSchema),
    ...(alwaysLoad && { _meta: { 'anthropic/alwaysLoad': true } }),
  }));

export async function runBridgeTool(tools, name, args, { prefix = 'bridge' } = {}) {
  const re = new RegExp(`^(?:mcp__)?${prefix}__`);
  const bare = String(name || '').replace(re, '').replace(/^(?:mcp__)?team__/, '');
  const t = (tools || []).find((x) => x.name === bare);
  const textErr = (s) => ({ content: [{ type: 'text', text: s }], isError: true });
  if (!t) return textErr(`Unknown tool "${name}"`);
  const checked = validateToolArgs(t.inputSchema, args ?? {});
  if (!checked.ok) return textErr(`Invalid tool arguments: ${checked.error}`);
  try {
    const r = await t.handler(checked.data, {});
    return {
      content: (r?.content || []).map((c) =>
        c.type === 'image' ? { type: 'image', data: c.data, mimeType: c.mimeType } : { type: 'text', text: String(c.text ?? '') },
      ),
      isError: !!r?.isError,
    };
  } catch (e) {
    return textErr(e?.message || String(e));
  }
}

export async function mcpRpc(tools, m, { alwaysLoad = false, serverName = 'bridge', serverTitle = 'codex-acp-shield MCP bridge' } = {}) {
  if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({
        protocolVersion: m.params?.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, title: serverTitle, version: '1.0.0' },
      });
    case 'tools/list':
      return ok({ tools: mcpToolSpecs(tools, { alwaysLoad }) });
    case 'tools/call':
      return ok(await runBridgeTool(tools, m.params?.name, m.params?.arguments, { prefix: serverName }));
    case 'ping':
    case 'server/discover':
      return ok({});
    default:
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
  }
}

/**
 * Start a loopback-only HTTP MCP server bound to 127.0.0.1 with an unguessable route token.
 */
export function bridgeMcpServer(tools, { serverName = 'bridge' } = {}) {
  const token = crypto.randomBytes(18).toString('hex');
  const route = `/mcp/${token}`;
  const srv = http.createServer((req, res) => {
    if (req.url !== route) return void res.writeHead(404).end();
    if (req.method === 'DELETE') return void res.writeHead(200).end();
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > LIMIT) req.destroy();
      else chunks.push(d);
    });
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      }
      const replies = (await Promise.all((Array.isArray(body) ? body : [body]).map((m) => mcpRpc(tools, m, { serverName })))).filter(Boolean);
      if (!replies.length) return void res.writeHead(202).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
    });
  });
  srv.requestTimeout = 0;

  const toolMap = new Map((tools || []).map((t) => [t.name, t]));
  const validateToolCall = (name, rawArgs) => {
    const t = toolMap.get(String(name || ''));
    if (!t) return false;
    if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) return false;
    const clean = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
    delete clean.toolSummary;
    return validateToolArgs(t.inputSchema, clean, { strict: true }).ok;
  };

  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${srv.address().port}${route}`;
      resolve({
        url,
        serverName,
        close: () => srv.close(),
        hasTool: (n) => toolMap.has(String(n || '')),
        validateToolCall,
      });
    });
  });
}

// Inline stdio -> HTTP JSON-RPC bridge for ACP agents without native HTTP MCP transport.
export const STDIO_HTTP_BRIDGE_CODE =
  "const url=process.argv[1];const rl=require('readline').createInterface({input:process.stdin});const out=(s)=>process.stdout.write(s+'\\n');let n=0,done=false;const end=()=>{if(done&&n===0)process.exit(0)};rl.on('line',async(l)=>{if(!l.trim())return;n++;let id;try{id=JSON.parse(l).id}catch{}try{const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json'},body:l});const t=(await r.text()).trim();if(t)out(t)}catch(e){if(id!==undefined&&id!==null)out(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:String(e&&e.message||e)}}))}finally{n--;end()}});rl.on('close',()=>{done=true;end()});";

export const stdioBridgeServer = (url, { name = 'bridge' } = {}) => ({
  name,
  command: process.execPath,
  args: ['-e', STDIO_HTTP_BRIDGE_CODE, url],
  env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
});
