#!/usr/bin/env node
// figma_bind_batch.mjs — Batch-bind variables to fills/strokes via WebSocket.
// Reads a JSON array of bindings from stdin or a file argument.
//
// Input format (JSON array):
// [
//   { "nodeId": "...", "variableId": "...", "property": "fill", "index": 0, "label": "optional" },
//   { "nodeId": "...", "variableId": "...", "property": "stroke", "index": 0 }
// ]
//
// Usage:
//   echo '[...]' | node figma_bind_batch.mjs <channel>
//   node figma_bind_batch.mjs <channel> bindings.json

import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let WebSocket;
const searchPaths = [
  process.env.FIGMA_BRIDGE_PATH || '',
  join(__dirname, '..', 'server', 'node_modules') + '/',
];
for (const p of searchPaths) {
  if (!p) continue;
  try {
    const req = createRequire(p.endsWith('/') ? p : p + '/');
    WebSocket = req('ws');
    break;
  } catch {}
}
if (!WebSocket) {
  console.error('Cannot find ws module. Run "npm run setup" first, or set FIGMA_BRIDGE_PATH.');
  process.exit(1);
}

const [,, channel, bindingsFile] = process.argv;
if (!channel) {
  console.error('Usage: node figma_bind_batch.mjs <channel> [bindings.json]');
  process.exit(1);
}

// Read bindings from file or stdin
let input;
if (bindingsFile) {
  input = readFileSync(bindingsFile, 'utf-8');
} else {
  input = readFileSync(0, 'utf-8'); // stdin
}
const bindings = JSON.parse(input);

const wsUrl = process.env.FIGMA_WS_URL || 'ws://localhost:3055';
const ws = new WebSocket(wsUrl);
let joined = false;
let pending = 0;
const results = [];

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'join', channel }));
});

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());

  if (!joined && msg.message && typeof msg.message.result === 'string' && msg.message.result.includes('Connected')) {
    joined = true;
    bindings.forEach((b, i) => {
      const id = `b_${i}`;
      const command = b.property === 'stroke' ? 'bind_variable_to_stroke' : 'bind_variable_to_fill';
      const indexKey = b.property === 'stroke' ? 'strokeIndex' : 'fillIndex';
      pending++;
      ws.send(JSON.stringify({
        type: 'message',
        channel,
        message: {
          id,
          command,
          params: { nodeId: b.nodeId, variableId: b.variableId, [indexKey]: b.index || 0, commandId: id },
        },
      }));
    });
    return;
  }

  if (joined && msg.message && msg.message.id && msg.message.id.startsWith('b_')) {
    const idx = parseInt(msg.message.id.slice(2));
    const b = bindings[idx];
    results.push({
      label: b.label || b.nodeId,
      success: !!(msg.message.result && msg.message.result.success),
      error: msg.message.error || null,
      variableName: msg.message.result?.variableName || null,
    });
    pending--;
    if (pending === 0) {
      const ok = results.filter(r => r.success).length;
      const fail = results.filter(r => !r.success).length;
      console.log(JSON.stringify({ total: results.length, success: ok, failed: fail, details: results }, null, 2));
      ws.close();
      process.exit(fail > 0 ? 1 : 0);
    }
  }
});

ws.on('error', (err) => {
  console.error('WebSocket error:', err.message);
  process.exit(1);
});

setTimeout(() => {
  console.error(JSON.stringify({ timeout: true, completed: results.length, pending }));
  ws.close();
  process.exit(1);
}, Number(process.env.FIGMA_TIMEOUT_MS) || 30000);
