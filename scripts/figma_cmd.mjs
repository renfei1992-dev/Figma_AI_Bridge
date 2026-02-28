#!/usr/bin/env node
// figma_cmd.mjs — Send a single command to the Figma AI Bridge plugin via WebSocket relay.
// Usage: node figma_cmd.mjs <channel> <command> [paramsJSON]
// Example: node figma_cmd.mjs 1234 scan_text_nodes '{"nodeId":"126:352596"}'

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

const [,, channel, command, paramsRaw] = process.argv;
if (!channel || !command) {
  console.error('Usage: node figma_cmd.mjs <channel> <command> [paramsJSON]');
  process.exit(1);
}

const params = paramsRaw ? JSON.parse(paramsRaw) : {};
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
