#!/usr/bin/env node
// relay.js — WebSocket relay server for Figma AI Bridge.
// Accepts connections from both the MCP server and the Figma plugin,
// forwards messages between clients in the same channel.
//
// Usage:
//   node server/relay.js [--port=3055]

import { createRequire } from "module";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Resolve ws from node_modules
let WebSocket, WebSocketServer;
const searchPaths = [
  join(__dirname, "node_modules") + "/",
  join(__dirname, "..", "server", "node_modules") + "/",
];
for (const p of searchPaths) {
  try {
    const req = createRequire(p);
    const wsModule = req("ws");
    WebSocket = wsModule;
    WebSocketServer = wsModule.WebSocketServer || wsModule.Server;
    break;
  } catch {}
}
if (!WebSocketServer) {
  console.error("Cannot find ws module. Run 'npm run setup' first.");
  process.exit(1);
}

// Parse --port argument
const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith("--port="));
const PORT = portArg ? parseInt(portArg.split("=")[1], 10) : 3055;

// Channel → Set<ws>
const channels = new Map();

const wss = new WebSocketServer({ port: PORT });

wss.on("listening", () => {
  console.log(`Figma AI Bridge relay server listening on ws://localhost:${PORT}`);
});

wss.on("connection", (ws) => {
  ws._channels = new Set();

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
      return;
    }

    // ── Join a channel ──────────────────────────────────────────
    if (msg.type === "join" && msg.channel) {
      const ch = msg.channel;

      // Add to channel
      if (!channels.has(ch)) channels.set(ch, new Set());
      channels.get(ch).add(ws);
      ws._channels.add(ch);

      // Confirm
      ws.send(
        JSON.stringify({
          type: "system",
          channel: ch,
          message: { result: `Connected to channel: ${ch}` },
        })
      );
      console.log(
        `Client joined channel "${ch}" (${channels.get(ch).size} clients)`
      );
      return;
    }

    // ── Forward message/progress to other clients in the channel ─
    if (
      (msg.type === "message" || msg.type === "progress_update") &&
      msg.channel
    ) {
      const ch = msg.channel;
      const peers = channels.get(ch);
      if (!peers) return;

      for (const peer of peers) {
        if (peer !== ws && peer.readyState === WebSocket.OPEN) {
          peer.send(raw.toString());
        }
      }
      return;
    }
  });

  ws.on("close", () => {
    // Remove from all channels
    for (const ch of ws._channels) {
      const peers = channels.get(ch);
      if (peers) {
        peers.delete(ws);
        if (peers.size === 0) channels.delete(ch);
      }
    }
  });

  ws.on("error", (err) => {
    console.error("Client error:", err.message);
  });
});

wss.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Another relay may be running.`
    );
    process.exit(1);
  }
  console.error("Server error:", err.message);
});
