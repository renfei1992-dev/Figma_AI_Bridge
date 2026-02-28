#!/usr/bin/env node
// figma_cmd.mjs — Send a single command to the Figma AI Bridge plugin via WebSocket relay.
// Always uses 'auto' channel. Accepts both old and new usage:
//   node figma_cmd.mjs <command> [paramsJSON]
//   node figma_cmd.mjs <channel> <command> [paramsJSON]   (channel arg is ignored, always 'auto')
// Example: node figma_cmd.mjs scan_text_nodes '{"nodeId":"126:352596"}'

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Resolve ws from the server's node_modules (installed via npm run setup)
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

const [,, rawArg1, rawArg2, rawArg3] = process.argv;
// Always use 'auto' as channel. Support both old and new usage.
let command, paramsRaw;
const channel = 'auto';
if (rawArg3 !== undefined) {
  // Old-style 3 args: figma_cmd.mjs <channel> <command> <params> — ignore channel
  command = rawArg2;
  paramsRaw = rawArg3;
} else if (rawArg2 !== undefined) {
  // 2 args: either (command, params) or old-style (channel, command)
  if (rawArg2.startsWith('{') || rawArg2.startsWith('[')) {
    command = rawArg1;
    paramsRaw = rawArg2;
  } else {
    command = rawArg2; // old-style: rawArg1 was channel (ignored)
  }
} else {
  command = rawArg1;
}
if (!command) {
  console.error('Usage: node figma_cmd.mjs <command> [paramsJSON]');
  process.exit(1);
}

let params = {};
if (paramsRaw) {
  // Support both inline JSON and file path arguments
  if (paramsRaw.startsWith('{') || paramsRaw.startsWith('[')) {
    params = JSON.parse(paramsRaw);
  } else {
    // Treat as a file path — read and parse the file
    const { readFileSync } = await import('fs');
    params = JSON.parse(readFileSync(paramsRaw, 'utf-8'));
  }
}
const id = `cmd_${Date.now()}`;
const wsUrl = process.env.FIGMA_WS_URL || 'ws://localhost:3055';

const ws = new WebSocket(wsUrl);
let joined = false;

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'join', channel }));
});

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());

  // Wait for join ack
  if (!joined && msg.message && typeof msg.message.result === 'string' && msg.message.result.includes('Connected')) {
    joined = true;
    ws.send(JSON.stringify({
      type: 'message',
      channel,
      message: { id, command, params: { ...params, commandId: id } },
    }));
    return;
  }

  // Capture our response
  if (joined && msg.message && msg.message.id === id) {
    console.log(JSON.stringify(msg.message, null, 2));
    ws.close();
    process.exit(0);
  }
});

ws.on('error', (err) => {
  console.error('WebSocket error:', err.message);
  process.exit(1);
});

setTimeout(() => {
  console.error('Timeout waiting for response');
  ws.close();
  process.exit(1);
}, Number(process.env.FIGMA_TIMEOUT_MS) || 15000);
