#!/usr/bin/env node

// Figma AI Bridge — MCP Server

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import WebSocket from "ws";
import { v4 as uuidv4 } from "uuid";

// ---------------------------------------------------------------------------
// Logger (writes to stderr so stdout stays clean for MCP stdio transport)
// ---------------------------------------------------------------------------
const logger = {
  info: (message) => process.stderr.write(`[INFO] ${message}\n`),
  debug: (message) => process.stderr.write(`[DEBUG] ${message}\n`),
  warn: (message) => process.stderr.write(`[WARN] ${message}\n`),
  error: (message) => process.stderr.write(`[ERROR] ${message}\n`),
  log: (message) => process.stderr.write(`[LOG] ${message}\n`),
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let ws = null;
const pendingRequests = new Map();
let currentChannel = null;
const DEFAULT_CHANNEL = "auto";

// ---------------------------------------------------------------------------
// MCP Server instance
// ---------------------------------------------------------------------------
const server = new McpServer({
  name: "FigmaAIBridge",
  version: "1.0.0",
});

// Parse --server= argument (default localhost)
const args = process.argv.slice(2);
const serverArg = args.find((arg) => arg.startsWith("--server="));
const serverUrl = serverArg ? serverArg.split("=")[1] : "localhost";
const WS_URL =
  serverUrl === "localhost"
    ? `ws://${serverUrl}`
    : `wss://${serverUrl}`;

// ===========================================================================
// TOOLS — Reading
// ===========================================================================

server.tool(
  "get_document_info",
  "Get detailed information about the current Figma document",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("get_document_info");
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting document info: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_selection",
  "Get information about the current selection in Figma",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("get_selection");
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting selection: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "read_my_design",
  "Get detailed information about the current selection in Figma, including all node details",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("read_my_design", {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting node info: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_node_info",
  "Get detailed information about a specific node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to get information about"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("get_node_info", { nodeId });
      return { content: [{ type: "text", text: JSON.stringify(filterFigmaNode(result)) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting node info: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_nodes_info",
  "Get detailed information about multiple nodes in Figma",
  {
    nodeIds: z.array(z.string()).describe("Array of node IDs to get information about"),
  },
  async ({ nodeIds }) => {
    try {
      const result = await sendCommandToFigma("get_nodes_info", { nodeIds }, 60000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting nodes info: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_styles",
  "Get all styles from the current Figma document",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("get_styles");
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting styles: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_local_components",
  "Get all local components from the Figma document",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("get_local_components");
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting local components: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_annotations",
  "Get all annotations in the current document or specific node",
  {
    nodeId: z.string().describe("node ID to get annotations for specific node"),
    includeCategories: z.boolean().optional().default(true).describe("Whether to include category information"),
  },
  async ({ nodeId, includeCategories }) => {
    try {
      const result = await sendCommandToFigma("get_annotations", { nodeId, includeCategories });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting annotations: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_instance_overrides",
  "Get all override properties from a selected component instance. These overrides can be applied to other instances, which will swap them to match the source component.",
  {
    nodeId: z.string().optional().describe("Optional ID of the component instance to get overrides from. If not provided, currently selected instance will be used."),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("get_instance_overrides", { instanceNodeId: nodeId || null });
      const typedResult = result;
      return {
        content: [{ type: "text", text: typedResult.success ? `Successfully got instance overrides: ${typedResult.message}` : `Failed to get instance overrides: ${typedResult.message}` }],
      };
    } catch (error) {
      return { content: [{ type: "text", text: `Error copying instance overrides: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_reactions",
  "Get Figma Prototyping Reactions from multiple nodes. CRITICAL: The output MUST be processed using the 'reaction_to_connector_strategy' prompt IMMEDIATELY to generate parameters for connector lines via the 'create_connections' tool.",
  {
    nodeIds: z.array(z.string()).describe("Array of node IDs to get reactions from"),
  },
  async ({ nodeIds }) => {
    try {
      const result = await sendCommandToFigma("get_reactions", { nodeIds });
      return {
        content: [
          { type: "text", text: JSON.stringify(result) },
          { type: "text", text: "IMPORTANT: You MUST now use the reaction data above and follow the `reaction_to_connector_strategy` prompt to prepare the parameters for the `create_connections` tool call. This is a required next step." },
        ],
        followUp: { type: "prompt", prompt: "reaction_to_connector_strategy" },
      };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting reactions: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// *** NEW — get_component_properties (added by Figma AI Bridge) ***
server.tool(
  "get_component_properties",
  "Get all component properties and their current values from a component instance",
  {
    nodeId: z.string().describe("The ID of the component instance to inspect"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("get_component_properties", { nodeId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting component properties: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Creating
// ===========================================================================

server.tool(
  "create_rectangle",
  "Create a new rectangle in Figma",
  {
    x: z.number().describe("X position"),
    y: z.number().describe("Y position"),
    width: z.number().describe("Width of the rectangle"),
    height: z.number().describe("Height of the rectangle"),
    name: z.string().optional().describe("Optional name for the rectangle"),
    parentId: z.string().optional().describe("Optional parent node ID to append the rectangle to"),
  },
  async ({ x, y, width, height, name, parentId }) => {
    try {
      const result = await sendCommandToFigma("create_rectangle", { x, y, width, height, name: name || "Rectangle", parentId });
      return { content: [{ type: "text", text: `Created rectangle "${JSON.stringify(result)}"` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating rectangle: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_frame",
  "Create a new frame in Figma",
  {
    x: z.number().describe("X position"),
    y: z.number().describe("Y position"),
    width: z.number().describe("Width of the frame"),
    height: z.number().describe("Height of the frame"),
    name: z.string().optional().describe("Optional name for the frame"),
    parentId: z.string().optional().describe("Optional parent node ID to append the frame to"),
    fillColor: z.object({
      r: z.number().min(0).max(1).describe("Red component (0-1)"),
      g: z.number().min(0).max(1).describe("Green component (0-1)"),
      b: z.number().min(0).max(1).describe("Blue component (0-1)"),
      a: z.number().min(0).max(1).optional().describe("Alpha component (0-1)"),
    }).optional().describe("Fill color in RGBA format"),
    strokeColor: z.object({
      r: z.number().min(0).max(1).describe("Red component (0-1)"),
      g: z.number().min(0).max(1).describe("Green component (0-1)"),
      b: z.number().min(0).max(1).describe("Blue component (0-1)"),
      a: z.number().min(0).max(1).optional().describe("Alpha component (0-1)"),
    }).optional().describe("Stroke color in RGBA format"),
    strokeWeight: z.number().positive().optional().describe("Stroke weight"),
    layoutMode: z.enum(["NONE", "HORIZONTAL", "VERTICAL"]).optional().describe("Auto-layout mode for the frame"),
    layoutWrap: z.enum(["NO_WRAP", "WRAP"]).optional().describe("Whether the auto-layout frame wraps its children"),
    paddingTop: z.number().optional().describe("Top padding for auto-layout frame"),
    paddingRight: z.number().optional().describe("Right padding for auto-layout frame"),
    paddingBottom: z.number().optional().describe("Bottom padding for auto-layout frame"),
    paddingLeft: z.number().optional().describe("Left padding for auto-layout frame"),
    primaryAxisAlignItems: z.enum(["MIN", "MAX", "CENTER", "SPACE_BETWEEN"]).optional().describe("Primary axis alignment for auto-layout frame"),
    counterAxisAlignItems: z.enum(["MIN", "MAX", "CENTER", "BASELINE"]).optional().describe("Counter axis alignment for auto-layout frame"),
    layoutSizingHorizontal: z.enum(["FIXED", "HUG", "FILL"]).optional().describe("Horizontal sizing mode for auto-layout frame"),
    layoutSizingVertical: z.enum(["FIXED", "HUG", "FILL"]).optional().describe("Vertical sizing mode for auto-layout frame"),
    itemSpacing: z.number().optional().describe("Distance between children in auto-layout frame"),
  },
  async ({ x, y, width, height, name, parentId, fillColor, strokeColor, strokeWeight, layoutMode, layoutWrap, paddingTop, paddingRight, paddingBottom, paddingLeft, primaryAxisAlignItems, counterAxisAlignItems, layoutSizingHorizontal, layoutSizingVertical, itemSpacing }) => {
    try {
      const result = await sendCommandToFigma("create_frame", {
        x, y, width, height,
        name: name || "Frame",
        parentId,
        fillColor: fillColor || { r: 1, g: 1, b: 1, a: 1 },
        strokeColor, strokeWeight, layoutMode, layoutWrap,
        paddingTop, paddingRight, paddingBottom, paddingLeft,
        primaryAxisAlignItems, counterAxisAlignItems,
        layoutSizingHorizontal, layoutSizingVertical, itemSpacing,
      });
      const typedResult = result;
      return { content: [{ type: "text", text: `Created frame "${typedResult.name}" with ID: ${typedResult.id}. Use the ID as the parentId to appendChild inside this frame.` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating frame: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_text",
  "Create a new text element in Figma",
  {
    x: z.number().describe("X position"),
    y: z.number().describe("Y position"),
    text: z.string().describe("Text content"),
    fontSize: z.number().optional().describe("Font size (default: 14)"),
    fontWeight: z.number().optional().describe("Font weight (e.g., 400 for Regular, 700 for Bold)"),
    fontColor: z.object({
      r: z.number().min(0).max(1).describe("Red component (0-1)"),
      g: z.number().min(0).max(1).describe("Green component (0-1)"),
      b: z.number().min(0).max(1).describe("Blue component (0-1)"),
      a: z.number().min(0).max(1).optional().describe("Alpha component (0-1)"),
    }).optional().describe("Font color in RGBA format"),
    name: z.string().optional().describe("Semantic layer name for the text node"),
    parentId: z.string().optional().describe("Optional parent node ID to append the text to"),
  },
  async ({ x, y, text, fontSize, fontWeight, fontColor, name, parentId }) => {
    try {
      const result = await sendCommandToFigma("create_text", {
        x, y, text,
        fontSize: fontSize || 14,
        fontWeight: fontWeight || 400,
        fontColor: fontColor || { r: 0, g: 0, b: 0, a: 1 },
        name: name || "Text",
        parentId,
      });
      const typedResult = result;
      return { content: [{ type: "text", text: `Created text "${typedResult.name}" with ID: ${typedResult.id}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating text: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_component_instance",
  "Create an instance of a component in Figma",
  {
    componentKey: z.string().describe("Key of the component to instantiate"),
    x: z.number().describe("X position"),
    y: z.number().describe("Y position"),
  },
  async ({ componentKey, x, y }) => {
    try {
      const result = await sendCommandToFigma("create_component_instance", { componentKey, x, y });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating component instance: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "clone_node",
  "Clone an existing node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to clone"),
    x: z.number().optional().describe("New X position for the clone"),
    y: z.number().optional().describe("New Y position for the clone"),
  },
  async ({ nodeId, x, y }) => {
    try {
      const result = await sendCommandToFigma("clone_node", { nodeId, x, y });
      const typedResult = result;
      return { content: [{ type: "text", text: `Cloned node "${typedResult.name}" with new ID: ${typedResult.id}${x !== undefined && y !== undefined ? ` at position (${x}, ${y})` : ""}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error cloning node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Editing
// ===========================================================================

server.tool(
  "set_fill_color",
  "Set the fill color of a node in Figma can be TextNode or FrameNode",
  {
    nodeId: z.string().describe("The ID of the node to modify"),
    r: z.number().min(0).max(1).describe("Red component (0-1)"),
    g: z.number().min(0).max(1).describe("Green component (0-1)"),
    b: z.number().min(0).max(1).describe("Blue component (0-1)"),
    a: z.number().min(0).max(1).optional().describe("Alpha component (0-1)"),
  },
  async ({ nodeId, r, g, b, a }) => {
    try {
      const result = await sendCommandToFigma("set_fill_color", { nodeId, color: { r, g, b, a: a || 1 } });
      const typedResult = result;
      return { content: [{ type: "text", text: `Set fill color of node "${typedResult.name}" to RGBA(${r}, ${g}, ${b}, ${a || 1})` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting fill color: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_stroke_color",
  "Set the stroke color of a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to modify"),
    r: z.number().min(0).max(1).describe("Red component (0-1)"),
    g: z.number().min(0).max(1).describe("Green component (0-1)"),
    b: z.number().min(0).max(1).describe("Blue component (0-1)"),
    a: z.number().min(0).max(1).optional().describe("Alpha component (0-1)"),
    weight: z.number().positive().optional().describe("Stroke weight"),
  },
  async ({ nodeId, r, g, b, a, weight }) => {
    try {
      const result = await sendCommandToFigma("set_stroke_color", { nodeId, color: { r, g, b, a: a || 1 }, weight: weight || 1 });
      const typedResult = result;
      return { content: [{ type: "text", text: `Set stroke color of node "${typedResult.name}" to RGBA(${r}, ${g}, ${b}, ${a || 1}) with weight ${weight || 1}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting stroke color: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_text_content",
  "Set the text content of an existing text node in Figma",
  {
    nodeId: z.string().describe("The ID of the text node to modify"),
    text: z.string().describe("New text content"),
  },
  async ({ nodeId, text }) => {
    try {
      const result = await sendCommandToFigma("set_text_content", { nodeId, text });
      const typedResult = result;
      return { content: [{ type: "text", text: `Updated text content of node "${typedResult.name}" to "${text}"` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting text content: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_multiple_text_contents",
  "Set multiple text contents parallelly in a node",
  {
    nodeId: z.string().describe("The ID of the node containing the text nodes to replace"),
    text: z.array(
      z.object({
        nodeId: z.string().describe("The ID of the text node"),
        text: z.string().describe("The replacement text"),
      })
    ).describe("Array of text node IDs and their replacement texts"),
  },
  async ({ nodeId, text }) => {
    try {
      if (!text || text.length === 0) {
        return { content: [{ type: "text", text: "No text provided" }] };
      }
      const initialStatus = { type: "text", text: `Starting text replacement for ${text.length} nodes. This will be processed in batches of 5...` };
      const totalToProcess = text.length;
      const result = await sendCommandToFigma("set_multiple_text_contents", { nodeId, text });
      const typedResult = result;
      const progressText = `\n      Text replacement completed:\n      - ${typedResult.replacementsApplied || 0} of ${totalToProcess} successfully updated\n      - ${typedResult.replacementsFailed || 0} failed\n      - Processed in ${typedResult.completedInChunks || 1} batches\n      `;
      const detailedResults = typedResult.results || [];
      const failedResults = detailedResults.filter((item) => !item.success);
      let detailedResponse = "";
      if (failedResults.length > 0) {
        detailedResponse = `\n\nNodes that failed:\n${failedResults.map((item) => `- ${item.nodeId}: ${item.error || "Unknown error"}`).join("\n")}`;
      }
      return { content: [initialStatus, { type: "text", text: progressText + detailedResponse }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting multiple text contents: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "move_node",
  "Move a node to a new position in Figma",
  {
    nodeId: z.string().describe("The ID of the node to move"),
    x: z.number().describe("New X position"),
    y: z.number().describe("New Y position"),
  },
  async ({ nodeId, x, y }) => {
    try {
      const result = await sendCommandToFigma("move_node", { nodeId, x, y });
      const typedResult = result;
      return { content: [{ type: "text", text: `Moved node "${typedResult.name}" to position (${x}, ${y})` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error moving node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "resize_node",
  "Resize a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to resize"),
    width: z.number().positive().describe("New width"),
    height: z.number().positive().describe("New height"),
  },
  async ({ nodeId, width, height }) => {
    try {
      const result = await sendCommandToFigma("resize_node", { nodeId, width, height });
      const typedResult = result;
      return { content: [{ type: "text", text: `Resized node "${typedResult.name}" to width ${width} and height ${height}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error resizing node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_corner_radius",
  "Set the corner radius of a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to modify"),
    radius: z.number().min(0).describe("Corner radius value"),
    corners: z.array(z.boolean()).length(4).optional().describe("Optional array of 4 booleans to specify which corners to round [topLeft, topRight, bottomRight, bottomLeft]"),
  },
  async ({ nodeId, radius, corners }) => {
    try {
      const result = await sendCommandToFigma("set_corner_radius", { nodeId, radius, corners: corners || [true, true, true, true] });
      const typedResult = result;
      return { content: [{ type: "text", text: `Set corner radius of node "${typedResult.name}" to ${radius}px` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting corner radius: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_layout_mode",
  "Set the layout mode and wrap behavior of a frame in Figma",
  {
    nodeId: z.string().describe("The ID of the frame to modify"),
    layoutMode: z.enum(["NONE", "HORIZONTAL", "VERTICAL"]).describe("Layout mode for the frame"),
    layoutWrap: z.enum(["NO_WRAP", "WRAP"]).optional().describe("Whether the auto-layout frame wraps its children"),
  },
  async ({ nodeId, layoutMode, layoutWrap }) => {
    try {
      const result = await sendCommandToFigma("set_layout_mode", { nodeId, layoutMode, layoutWrap: layoutWrap || "NO_WRAP" });
      const typedResult = result;
      return { content: [{ type: "text", text: `Set layout mode of frame "${typedResult.name}" to ${layoutMode}${layoutWrap ? ` with ${layoutWrap}` : ""}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting layout mode: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_padding",
  "Set padding values for an auto-layout frame in Figma",
  {
    nodeId: z.string().describe("The ID of the frame to modify"),
    paddingTop: z.number().optional().describe("Top padding value"),
    paddingRight: z.number().optional().describe("Right padding value"),
    paddingBottom: z.number().optional().describe("Bottom padding value"),
    paddingLeft: z.number().optional().describe("Left padding value"),
  },
  async ({ nodeId, paddingTop, paddingRight, paddingBottom, paddingLeft }) => {
    try {
      const result = await sendCommandToFigma("set_padding", { nodeId, paddingTop, paddingRight, paddingBottom, paddingLeft });
      const typedResult = result;
      const msgs = [];
      if (paddingTop !== undefined) msgs.push(`top: ${paddingTop}`);
      if (paddingRight !== undefined) msgs.push(`right: ${paddingRight}`);
      if (paddingBottom !== undefined) msgs.push(`bottom: ${paddingBottom}`);
      if (paddingLeft !== undefined) msgs.push(`left: ${paddingLeft}`);
      return { content: [{ type: "text", text: `Set padding (${msgs.join(", ")}) for frame "${typedResult.name}"` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting padding: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_axis_align",
  "Set primary and counter axis alignment for an auto-layout frame in Figma",
  {
    nodeId: z.string().describe("The ID of the frame to modify"),
    primaryAxisAlignItems: z.enum(["MIN", "MAX", "CENTER", "SPACE_BETWEEN"]).optional().describe("Primary axis alignment"),
    counterAxisAlignItems: z.enum(["MIN", "MAX", "CENTER", "BASELINE"]).optional().describe("Counter axis alignment"),
  },
  async ({ nodeId, primaryAxisAlignItems, counterAxisAlignItems }) => {
    try {
      const result = await sendCommandToFigma("set_axis_align", { nodeId, primaryAxisAlignItems, counterAxisAlignItems });
      const typedResult = result;
      const msgs = [];
      if (primaryAxisAlignItems !== undefined) msgs.push(`primary: ${primaryAxisAlignItems}`);
      if (counterAxisAlignItems !== undefined) msgs.push(`counter: ${counterAxisAlignItems}`);
      return { content: [{ type: "text", text: `Set axis alignment (${msgs.join(", ")}) for frame "${typedResult.name}"` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting axis alignment: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_layout_sizing",
  "Set horizontal and vertical sizing modes for an auto-layout frame in Figma",
  {
    nodeId: z.string().describe("The ID of the frame to modify"),
    layoutSizingHorizontal: z.enum(["FIXED", "HUG", "FILL"]).optional().describe("Horizontal sizing mode"),
    layoutSizingVertical: z.enum(["FIXED", "HUG", "FILL"]).optional().describe("Vertical sizing mode"),
  },
  async ({ nodeId, layoutSizingHorizontal, layoutSizingVertical }) => {
    try {
      const result = await sendCommandToFigma("set_layout_sizing", { nodeId, layoutSizingHorizontal, layoutSizingVertical });
      const typedResult = result;
      const msgs = [];
      if (layoutSizingHorizontal !== undefined) msgs.push(`horizontal: ${layoutSizingHorizontal}`);
      if (layoutSizingVertical !== undefined) msgs.push(`vertical: ${layoutSizingVertical}`);
      return { content: [{ type: "text", text: `Set layout sizing (${msgs.join(", ")}) for frame "${typedResult.name}"` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting layout sizing: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_item_spacing",
  "Set distance between children in an auto-layout frame",
  {
    nodeId: z.string().describe("The ID of the frame to modify"),
    itemSpacing: z.number().optional().describe("Distance between children"),
    counterAxisSpacing: z.number().optional().describe("Distance between wrapped rows/columns. Only works when layoutWrap is set to WRAP."),
  },
  async ({ nodeId, itemSpacing, counterAxisSpacing }) => {
    try {
      const params = { nodeId };
      if (itemSpacing !== undefined) params.itemSpacing = itemSpacing;
      if (counterAxisSpacing !== undefined) params.counterAxisSpacing = counterAxisSpacing;
      const result = await sendCommandToFigma("set_item_spacing", params);
      const typedResult = result;
      let message = `Updated spacing for frame "${typedResult.name}":`;
      if (itemSpacing !== undefined) message += ` itemSpacing=${itemSpacing}`;
      if (counterAxisSpacing !== undefined) message += ` counterAxisSpacing=${counterAxisSpacing}`;
      return { content: [{ type: "text", text: message }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting spacing: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_annotation",
  "Create or update an annotation",
  {
    nodeId: z.string().describe("The ID of the node to annotate"),
    annotationId: z.string().optional().describe("The ID of the annotation to update (if updating existing annotation)"),
    labelMarkdown: z.string().describe("The annotation text in markdown format"),
    categoryId: z.string().optional().describe("The ID of the annotation category"),
    properties: z.array(z.object({ type: z.string() })).optional().describe("Additional properties for the annotation"),
  },
  async ({ nodeId, annotationId, labelMarkdown, categoryId, properties }) => {
    try {
      const result = await sendCommandToFigma("set_annotation", { nodeId, annotationId, labelMarkdown, categoryId, properties });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting annotation: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_multiple_annotations",
  "Set multiple annotations parallelly in a node",
  {
    nodeId: z.string().describe("The ID of the node containing the elements to annotate"),
    annotations: z.array(
      z.object({
        nodeId: z.string().describe("The ID of the node to annotate"),
        labelMarkdown: z.string().describe("The annotation text in markdown format"),
        categoryId: z.string().optional().describe("The ID of the annotation category"),
        annotationId: z.string().optional().describe("The ID of the annotation to update"),
        properties: z.array(z.object({ type: z.string() })).optional().describe("Additional properties"),
      })
    ).describe("Array of annotations to apply"),
  },
  async ({ nodeId, annotations }) => {
    try {
      if (!annotations || annotations.length === 0) {
        return { content: [{ type: "text", text: "No annotations provided" }] };
      }
      const initialStatus = { type: "text", text: `Starting annotation process for ${annotations.length} nodes. This will be processed in batches of 5...` };
      const totalToProcess = annotations.length;
      const result = await sendCommandToFigma("set_multiple_annotations", { nodeId, annotations });
      const typedResult = result;
      const progressText = `\n      Annotation process completed:\n      - ${typedResult.annotationsApplied || 0} of ${totalToProcess} successfully applied\n      - ${typedResult.annotationsFailed || 0} failed\n      - Processed in ${typedResult.completedInChunks || 1} batches\n      `;
      const detailedResults = typedResult.results || [];
      const failedResults = detailedResults.filter((item) => !item.success);
      let detailedResponse = "";
      if (failedResults.length > 0) {
        detailedResponse = `\n\nNodes that failed:\n${failedResults.map((item) => `- ${item.nodeId}: ${item.error || "Unknown error"}`).join("\n")}`;
      }
      return { content: [initialStatus, { type: "text", text: progressText + detailedResponse }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting multiple annotations: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_instance_overrides",
  "Apply previously copied overrides to selected component instances. Target instances will be swapped to the source component and all copied override properties will be applied.",
  {
    sourceInstanceId: z.string().describe("ID of the source component instance"),
    targetNodeIds: z.array(z.string()).describe("Array of target instance IDs"),
  },
  async ({ sourceInstanceId, targetNodeIds }) => {
    try {
      const result = await sendCommandToFigma("set_instance_overrides", { sourceInstanceId, targetNodeIds: targetNodeIds || [] });
      const typedResult = result;
      if (typedResult.success) {
        const successCount = typedResult.results?.filter((r) => r.success).length || 0;
        return { content: [{ type: "text", text: `Successfully applied ${typedResult.totalCount || 0} overrides to ${successCount} instances.` }] };
      } else {
        return { content: [{ type: "text", text: `Failed to set instance overrides: ${typedResult.message}` }] };
      }
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting instance overrides: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// *** NEW — set_component_properties (added by Figma AI Bridge) ***
server.tool(
  "set_component_properties",
  "Set component properties (variant properties) on a component instance in Figma. Use this to switch variants like Type, Size, Style, etc.",
  {
    nodeId: z.string().describe("The ID of the component instance to modify"),
    properties: z.record(z.string()).describe('Object mapping property names to values, e.g. {"Type": "Icon only", "Size": "Small"}'),
  },
  async ({ nodeId, properties }) => {
    try {
      const result = await sendCommandToFigma("set_component_properties", { nodeId, properties });
      const typedResult = result;
      return {
        content: [{
          type: "text",
          text: typedResult.success
            ? `Successfully set component properties on "${typedResult.name}": ${JSON.stringify(properties)}`
            : `Failed to set component properties: ${typedResult.message || "Unknown error"}`,
        }],
      };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting component properties: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Other
// ===========================================================================

server.tool(
  "delete_node",
  "Delete a node from Figma",
  {
    nodeId: z.string().describe("The ID of the node to delete"),
  },
  async ({ nodeId }) => {
    try {
      await sendCommandToFigma("delete_node", { nodeId });
      return { content: [{ type: "text", text: `Deleted node with ID: ${nodeId}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error deleting node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "delete_multiple_nodes",
  "Delete multiple nodes from Figma at once",
  {
    nodeIds: z.array(z.string()).describe("Array of node IDs to delete"),
  },
  async ({ nodeIds }) => {
    try {
      const result = await sendCommandToFigma("delete_multiple_nodes", { nodeIds });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error deleting multiple nodes: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "export_node_as_image",
  "Export a node as an image from Figma",
  {
    nodeId: z.string().describe("The ID of the node to export"),
    format: z.enum(["PNG", "JPG", "SVG", "PDF"]).optional().describe("Export format"),
    scale: z.number().positive().optional().describe("Export scale"),
  },
  async ({ nodeId, format, scale }) => {
    try {
      const result = await sendCommandToFigma("export_node_as_image", { nodeId, format: format || "PNG", scale: scale || 1 });
      const typedResult = result;
      return { content: [{ type: "image", data: typedResult.imageData, mimeType: typedResult.mimeType || "image/png" }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error exporting node as image: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "scan_text_nodes",
  "Scan all text nodes in the selected Figma node",
  {
    nodeId: z.string().describe("ID of the node to scan"),
  },
  async ({ nodeId }) => {
    try {
      const initialStatus = { type: "text", text: "Starting text node scanning. This may take a moment for large designs..." };
      const result = await sendCommandToFigma("scan_text_nodes", { nodeId, useChunking: true, chunkSize: 10 });
      if (result && typeof result === "object" && "chunks" in result) {
        const typedResult = result;
        const summaryText = `\n        Scan completed:\n        - Found ${typedResult.totalNodes} text nodes\n        - Processed in ${typedResult.chunks} chunks\n        `;
        return { content: [initialStatus, { type: "text", text: summaryText }, { type: "text", text: JSON.stringify(typedResult.textNodes, null, 2) }] };
      }
      return { content: [initialStatus, { type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error scanning text nodes: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "scan_nodes_by_types",
  "Scan for child nodes with specific types in the selected Figma node",
  {
    nodeId: z.string().describe("ID of the node to scan"),
    types: z.array(z.string()).describe("Array of node types to find (e.g. ['COMPONENT', 'FRAME'])"),
  },
  async ({ nodeId, types }) => {
    try {
      const initialStatus = { type: "text", text: `Starting node type scanning for types: ${types.join(", ")}...` };
      const result = await sendCommandToFigma("scan_nodes_by_types", { nodeId, types });
      if (result && typeof result === "object" && "matchingNodes" in result) {
        const typedResult = result;
        const summaryText = `Scan completed: Found ${typedResult.count} nodes matching types: ${typedResult.searchedTypes.join(", ")}`;
        return { content: [initialStatus, { type: "text", text: summaryText }, { type: "text", text: JSON.stringify(typedResult.matchingNodes, null, 2) }] };
      }
      return { content: [initialStatus, { type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error scanning nodes by types: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_focus",
  "Set focus on a specific node in Figma by selecting it and scrolling viewport to it",
  {
    nodeId: z.string().describe("The ID of the node to focus on"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("set_focus", { nodeId });
      const typedResult = result;
      return { content: [{ type: "text", text: `Focused on node "${typedResult.name}" (ID: ${typedResult.id})` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting focus: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_selections",
  "Set selection to multiple nodes in Figma and scroll viewport to show them",
  {
    nodeIds: z.array(z.string()).describe("Array of node IDs to select"),
  },
  async ({ nodeIds }) => {
    try {
      const result = await sendCommandToFigma("set_selections", { nodeIds });
      const typedResult = result;
      return { content: [{ type: "text", text: `Selected ${typedResult.count} nodes: ${typedResult.selectedNodes.map((n) => `"${n.name}" (${n.id})`).join(", ")}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting selections: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_default_connector",
  "Set a copied connector node as the default connector",
  {
    connectorId: z.string().optional().describe("The ID of the connector node to set as default"),
  },
  async ({ connectorId }) => {
    try {
      const result = await sendCommandToFigma("set_default_connector", { connectorId });
      return { content: [{ type: "text", text: `Default connector set: ${JSON.stringify(result)}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting default connector: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_connections",
  "Create connections between nodes using the default connector style",
  {
    connections: z.array(z.object({
      startNodeId: z.string().describe("ID of the starting node"),
      endNodeId: z.string().describe("ID of the ending node"),
      text: z.string().optional().describe("Optional text to display on the connector"),
    })).describe("Array of node connections to create"),
  },
  async ({ connections }) => {
    try {
      if (!connections || connections.length === 0) {
        return { content: [{ type: "text", text: "No connections provided" }] };
      }
      const result = await sendCommandToFigma("create_connections", { connections });
      return { content: [{ type: "text", text: `Created ${connections.length} connections: ${JSON.stringify(result)}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating connections: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "join_channel",
  "Join a specific channel to communicate with Figma. The server auto-joins the 'auto' channel by default, so this is only needed to switch to a different channel.",
  {
    channel: z.string().describe("The name of the channel to join"),
  },
  async ({ channel }) => {
    try {
      if (!channel) {
        return {
          content: [{ type: "text", text: "Please provide a channel name to join." }],
        };
      }
      joinChannel(channel);
      return { content: [{ type: "text", text: `Successfully joined channel: ${channel}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error joining channel: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Page & structure management
// ===========================================================================

server.tool(
  "rename_node",
  "Rename a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node to rename"),
    name: z.string().describe("The new name for the node"),
  },
  async ({ nodeId, name }) => {
    try {
      const result = await sendCommandToFigma("rename_node", { nodeId, name });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error renaming node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "list_pages",
  "List all pages in the current Figma document",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("list_pages");
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error listing pages: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_page",
  "Create a new page in the Figma document",
  {
    name: z.string().describe("Name for the new page"),
  },
  async ({ name }) => {
    try {
      const result = await sendCommandToFigma("create_page", { name });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating page: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_current_page",
  "Switch to a specific page in the Figma document",
  {
    pageId: z.string().describe("The ID of the page to switch to"),
  },
  async ({ pageId }) => {
    try {
      const result = await sendCommandToFigma("set_current_page", { pageId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting current page: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_visibility",
  "Show or hide a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node"),
    visible: z.boolean().describe("Whether the node should be visible"),
  },
  async ({ nodeId, visible }) => {
    try {
      const result = await sendCommandToFigma("set_visibility", { nodeId, visible });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting visibility: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "set_opacity",
  "Set the opacity of a node in Figma",
  {
    nodeId: z.string().describe("The ID of the node"),
    opacity: z.number().min(0).max(1).describe("Opacity value between 0 and 1"),
  },
  async ({ nodeId, opacity }) => {
    try {
      const result = await sendCommandToFigma("set_opacity", { nodeId, opacity });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error setting opacity: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "group_nodes",
  "Group multiple nodes together in Figma",
  {
    nodeIds: z.array(z.string()).describe("Array of node IDs to group"),
    parentId: z.string().optional().describe("Optional parent frame ID"),
  },
  async ({ nodeIds, parentId }) => {
    try {
      const result = await sendCommandToFigma("group_nodes", { nodeIds, parentId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error grouping nodes: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "ungroup_nodes",
  "Ungroup a group node in Figma, moving children to its parent",
  {
    nodeId: z.string().describe("The ID of the group node to ungroup"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("ungroup_nodes", { nodeId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error ungrouping nodes: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "reparent_node",
  "Move a node to a new parent frame in Figma",
  {
    nodeId: z.string().describe("The ID of the node to move"),
    newParentId: z.string().describe("The ID of the new parent node"),
    index: z.number().optional().describe("Optional insertion index within the new parent"),
  },
  async ({ nodeId, newParentId, index }) => {
    try {
      const result = await sendCommandToFigma("reparent_node", { nodeId, newParentId, index });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error reparenting node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "reorder_node",
  "Change the z-order of a node within its parent (bring forward, send back, etc.)",
  {
    nodeId: z.string().describe("The ID of the node to reorder"),
    index: z.number().describe("The new index position within the parent"),
  },
  async ({ nodeId, index }) => {
    try {
      const result = await sendCommandToFigma("reorder_node", { nodeId, index });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error reordering node: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_section",
  "Create a section frame in Figma (for organizing related content)",
  {
    name: z.string().describe("Name for the section"),
    x: z.number().optional().describe("X position"),
    y: z.number().optional().describe("Y position"),
    width: z.number().optional().describe("Section width"),
    height: z.number().optional().describe("Section height"),
  },
  async (params) => {
    try {
      const result = await sendCommandToFigma("create_section", params);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating section: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Design token variables
// ===========================================================================

server.tool(
  "scan_bound_variables",
  "Scan a node tree for all bound design token variables",
  {
    nodeId: z.string().describe("Root node ID to scan from"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("scan_bound_variables", { nodeId }, 30000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error scanning bound variables: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "collect_bound_variables",
  "Collect and aggregate all bound design token variables across a node tree with their resolved values",
  {
    nodeId: z.string().describe("Root node ID to collect from"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("collect_bound_variables", { nodeId }, 60000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error collecting bound variables: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "get_bound_variables",
  "Get variables bound to a specific node",
  {
    nodeId: z.string().describe("The node ID to check"),
  },
  async ({ nodeId }) => {
    try {
      const result = await sendCommandToFigma("get_bound_variables", { nodeId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting bound variables: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "resolve_variable",
  "Resolve a Figma variable by ID to get its current value",
  {
    variableId: z.string().describe("The variable ID to resolve"),
  },
  async ({ variableId }) => {
    try {
      const result = await sendCommandToFigma("resolve_variable", { variableId });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error resolving variable: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "bind_variable_to_fill",
  "Bind a design token variable to a node's fill color",
  {
    nodeId: z.string().describe("The node ID"),
    variableId: z.string().describe("The variable ID to bind"),
    index: z.number().optional().describe("Fill index (default 0)"),
  },
  async ({ nodeId, variableId, index }) => {
    try {
      const result = await sendCommandToFigma("bind_variable_to_fill", { nodeId, variableId, index: index ?? 0 });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error binding variable to fill: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "bind_variable_to_stroke",
  "Bind a design token variable to a node's stroke color",
  {
    nodeId: z.string().describe("The node ID"),
    variableId: z.string().describe("The variable ID to bind"),
    index: z.number().optional().describe("Stroke index (default 0)"),
  },
  async ({ nodeId, variableId, index }) => {
    try {
      const result = await sendCommandToFigma("bind_variable_to_stroke", { nodeId, variableId, index: index ?? 0 });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error binding variable to stroke: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// TOOLS — Skill-specific commands
// ===========================================================================

server.tool(
  "get_canvas_bounds",
  "Get the bounding box of all top-level children on the current Figma page. Use to find where existing content is so you can place new content without overlap.",
  {},
  async () => {
    try {
      const result = await sendCommandToFigma("get_canvas_bounds", {}, 15000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error getting canvas bounds: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_slide",
  "Create a single presentation slide in Figma. Supports types: title, content, visual, statement, columns, comparison, numbered.",
  {
    type: z.enum(["title", "content", "visual", "statement", "columns", "comparison", "numbered"]).describe("Slide layout type"),
    title: z.string().optional().describe("Slide title"),
    header: z.string().optional().describe("Small header text (deck title)"),
    body: z.string().optional().describe("Body text for content/visual slides"),
    statement: z.string().optional().describe("Large statement text for statement slides"),
    points: z.array(z.object({
      heading: z.string(),
      description: z.string(),
    })).optional().describe("Key points for content slides"),
    columns: z.array(z.object({
      text: z.string(),
    })).optional().describe("Column text blocks for columns slides"),
    headers: z.array(z.string()).optional().describe("Table column headers for comparison slides"),
    rows: z.array(z.array(z.string())).optional().describe("Table rows for comparison slides"),
    items: z.array(z.object({
      text: z.string(),
      detail: z.string().optional(),
    })).optional().describe("Numbered items for numbered slides"),
    templateNodeId: z.string().optional().describe("Node ID to clone for title slides"),
    imageNodeId: z.string().optional().describe("Node ID to clone as visual for visual slides"),
    x: z.number().optional().describe("X position on canvas"),
    y: z.number().optional().describe("Y position on canvas"),
  },
  async (params) => {
    try {
      const result = await sendCommandToFigma("create_slide", params, 60000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating slide: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_doc_page",
  "Create a structured documentation page in Figma with title, sections (body text, columns, or tables), and separators. One command builds the entire page.",
  {
    title: z.string().describe("Document title"),
    width: z.number().optional().describe("Page width in pixels (default 1600)"),
    x: z.number().optional().describe("X position on canvas"),
    y: z.number().optional().describe("Y position on canvas"),
    sections: z.array(z.object({
      heading: z.string().describe("Section heading"),
      body: z.string().optional().describe("Paragraph text with line breaks"),
      columns: z.array(z.object({
        text: z.string(),
        imageNodeId: z.string().optional(),
      })).optional().describe("Side-by-side text columns"),
      table: z.object({
        headers: z.array(z.string()),
        rows: z.array(z.array(z.string())),
      }).optional().describe("Structured table data"),
      imageNodeId: z.string().optional().describe("Node ID to clone as image in section"),
    })).describe("Array of content sections"),
  },
  async (params) => {
    try {
      const result = await sendCommandToFigma("create_doc_page", params, 60000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating doc page: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "create_workflow_diagram",
  "Create a workflow diagram / flowchart in Figma with shapes (start, end, process, decision, subprocess, note), arrows, labels, and automatic graph layout.",
  {
    title: z.string().optional().describe("Diagram title"),
    direction: z.enum(["TB", "LR"]).optional().describe("Layout direction: top-to-bottom or left-to-right"),
    nodes: z.array(z.object({
      id: z.string().describe("Unique node identifier"),
      type: z.enum(["start", "end", "process", "decision", "subprocess", "note"]).describe("Shape type"),
      label: z.string().describe("Display text inside the shape"),
      sublabel: z.string().optional().describe("Smaller text below the shape"),
      x: z.number().optional().describe("Manual X position override"),
      y: z.number().optional().describe("Manual Y position override"),
    })).describe("Node definitions"),
    edges: z.array(z.object({
      from: z.string().describe("Source node id"),
      to: z.string().describe("Target node id"),
      label: z.string().optional().describe("Text label on the arrow"),
    })).describe("Edge definitions"),
    swimlanes: z.array(z.object({
      id: z.string(),
      label: z.string(),
      nodeIds: z.array(z.string()),
    })).optional().describe("Optional swimlane groupings"),
    x: z.number().optional().describe("Canvas placement X offset"),
    y: z.number().optional().describe("Canvas placement Y offset"),
    spacing: z.object({
      nodeWidth: z.number().optional(),
      nodeHeight: z.number().optional(),
      horizontalGap: z.number().optional(),
      verticalGap: z.number().optional(),
    }).optional().describe("Override default spacing"),
  },
  async (params) => {
    try {
      const result = await sendCommandToFigma("create_workflow_diagram", params, 60000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating workflow diagram: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

server.tool(
  "batch_slides",
  "Create multiple presentation slides in Figma in a single batch call. Much faster than creating slides one at a time. Each slide can be of type: title, content, visual, statement, columns, comparison, or numbered.",
  {
    slides: z.array(z.object({
      type: z.enum(["title", "content", "visual", "statement", "columns", "comparison", "numbered"]).describe("Slide layout type"),
      title: z.string().optional().describe("Slide title"),
      header: z.string().optional().describe("Small header text (deck title)"),
      body: z.string().optional().describe("Body text for content/visual slides"),
      statement: z.string().optional().describe("Large statement text for statement slides"),
      points: z.array(z.object({
        heading: z.string(),
        description: z.string(),
      })).optional().describe("Key points for content slides"),
      columns: z.array(z.object({
        text: z.string(),
      })).optional().describe("Column text blocks for columns slides"),
      headers: z.array(z.string()).optional().describe("Table column headers for comparison slides"),
      rows: z.array(z.array(z.string())).optional().describe("Table rows for comparison slides"),
      items: z.array(z.object({
        text: z.string(),
        detail: z.string().optional(),
      })).optional().describe("Numbered items for numbered slides"),
      templateNodeId: z.string().optional().describe("Node ID to clone for title slides"),
      imageNodeId: z.string().optional().describe("Node ID to clone as visual for visual slides"),
      x: z.number().optional().describe("X position (auto-calculated if omitted)"),
      y: z.number().optional().describe("Y position (auto-calculated if omitted)"),
    })).describe("Array of slide definitions to create"),
  },
  async ({ slides }) => {
    try {
      const result = await sendCommandToFigma("batch_slides", { slides }, 300000);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error creating slides: ${error instanceof Error ? error.message : String(error)}` }] };
    }
  }
);

// ===========================================================================
// PROMPTS
// ===========================================================================

server.prompt(
  "design_strategy",
  "Best practices for working with Figma designs",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `When working with Figma designs, follow these best practices:

1. Start with Document Structure:
   - First use get_document_info() to understand the current document
   - Plan your layout hierarchy before creating elements
   - Create a main container frame for each screen/section

2. Naming Conventions:
   - Use descriptive, semantic names for all elements
   - Follow a consistent naming pattern (e.g., "Login Screen", "Logo Container", "Email Input")

3. Layout Hierarchy:
   - Create parent frames first, then add child elements
   - Use parentId to maintain proper hierarchy

4. Element Creation:
   - Use create_frame() for containers and input fields
   - Use create_text() for labels, buttons text, and links
   - Set appropriate colors and styles

5. Modifying existing elements:
   - Use set_text_content() to modify text content
   - Use set_component_properties() to switch component variants

6. Best Practices:
   - Verify each creation with get_node_info()
   - Use parentId to maintain proper hierarchy
   - Group related elements together in frames
   - Keep consistent spacing and alignment`,
      },
    }],
    description: "Best practices for working with Figma designs",
  })
);

server.prompt(
  "read_design_strategy",
  "Best practices for reading Figma designs",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `When reading Figma designs, follow these best practices:

1. Start with selection:
   - First use read_my_design() to understand the current selection
   - If no selection ask user to select single or multiple nodes`,
      },
    }],
    description: "Best practices for reading Figma designs",
  })
);

server.prompt(
  "text_replacement_strategy",
  "Systematic approach for replacing text in Figma designs",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `# Intelligent Text Replacement Strategy

## 1. Analyze Design & Identify Structure
- Scan text nodes to understand the overall structure of the design
- Use scan_text_nodes(nodeId) and get_node_info(nodeId) to identify text nodes

## 2. Strategic Chunking for Complex Designs
- Divide replacement tasks into logical content chunks
- Use structural, spatial, semantic, or component-based chunking strategies

## 3. Progressive Replacement with Verification
- Clone the node for safety: clone_node(nodeId, x, y)
- Replace text chunk by chunk: set_multiple_text_contents(nodeId, text)
- Verify each chunk: export_node_as_image(nodeId, format, scale)

## 4. Best Practices
- Preserve design intent and structural consistency
- Use visual feedback to verify each chunk
- Respect content relationships across chunks`,
      },
    }],
    description: "Systematic approach for replacing text in Figma designs",
  })
);

server.prompt(
  "annotation_conversion_strategy",
  "Strategy for converting manual annotations to Figma's native annotations",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `# Automatic Annotation Conversion

## Process:
1. Get selected frame with get_selection()
2. Scan text nodes with scan_text_nodes(nodeId) to find annotation markers
3. Scan target UI elements with scan_nodes_by_types(nodeId, types)
4. Match annotations to targets using path, name, or proximity-based matching
5. Apply native annotations with set_multiple_annotations(nodeId, annotations)`,
      },
    }],
    description: "Strategy for converting manual annotations to Figma's native annotations",
  })
);

server.prompt(
  "swap_overrides_instances",
  "Guide to swap instance overrides between instances",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `# Swap Component Instance and Override Strategy

## Process:
1. Use get_selection() to identify instances
2. Use get_instance_overrides(nodeId) to extract source overrides
3. Use set_instance_overrides(sourceInstanceId, targetNodeIds) to apply to targets
4. Verify with get_node_info() or read_my_design()`,
      },
    }],
    description: "Strategy for transferring overrides between component instances in Figma",
  })
);

server.prompt(
  "reaction_to_connector_strategy",
  "Strategy for converting Figma prototype reactions to connector lines",
  () => ({
    messages: [{
      role: "assistant",
      content: {
        type: "text",
        text: `# Convert Prototype Reactions to Connector Lines

## Process:
1. Call read_my_design() for context, then set_default_connector() without connectorId
2. Filter get_reactions output: keep NAVIGATE, OPEN_OVERLAY, SWAP_OVERLAY actions with valid destinationId
3. Generate descriptive labels (e.g. "On click, navigate to [name]")
4. Build connections array: [{startNodeId, endNodeId, text}]
5. Call create_connections(connections)`,
      },
    }],
    description: "Strategy for converting Figma prototype reactions to connector lines",
  })
);

// ===========================================================================
// Node filtering helper
// ===========================================================================

function rgbaToHex(color) {
  if (typeof color === "string" && color.startsWith("#")) return color;
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = Math.round(color.a * 255);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}${a === 255 ? "" : a.toString(16).padStart(2, "0")}`;
}

function filterFigmaNode(node) {
  if (!node) return null;
  if (node.type === "VECTOR") return null;

  const filtered = { id: node.id, name: node.name, type: node.type };

  if (node.fills && node.fills.length > 0) {
    filtered.fills = node.fills.map((fill) => {
      const f = { ...fill };
      delete f.boundVariables;
      delete f.imageRef;
      if (f.gradientStops) {
        f.gradientStops = f.gradientStops.map((stop) => {
          const s = { ...stop };
          if (s.color) s.color = rgbaToHex(s.color);
          delete s.boundVariables;
          return s;
        });
      }
      if (f.color) f.color = rgbaToHex(f.color);
      return f;
    });
  }

  if (node.strokes && node.strokes.length > 0) {
    filtered.strokes = node.strokes.map((stroke) => {
      const s = { ...stroke };
      delete s.boundVariables;
      if (s.color) s.color = rgbaToHex(s.color);
      return s;
    });
  }

  if (node.cornerRadius !== undefined) filtered.cornerRadius = node.cornerRadius;
  if (node.absoluteBoundingBox) filtered.absoluteBoundingBox = node.absoluteBoundingBox;
  if (node.characters) filtered.characters = node.characters;

  if (node.style) {
    filtered.style = {
      fontFamily: node.style.fontFamily,
      fontStyle: node.style.fontStyle,
      fontWeight: node.style.fontWeight,
      fontSize: node.style.fontSize,
      textAlignHorizontal: node.style.textAlignHorizontal,
      letterSpacing: node.style.letterSpacing,
      lineHeightPx: node.style.lineHeightPx,
    };
  }

  if (node.children) {
    filtered.children = node.children.map((child) => filterFigmaNode(child)).filter((c) => c !== null);
  }

  return filtered;
}

// ===========================================================================
// WebSocket connection & command transport
// ===========================================================================

function connectToFigma(port = 3055) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    logger.info("Already connected to Figma");
    return;
  }

  const wsUrl = serverUrl === "localhost" ? `${WS_URL}:${port}` : WS_URL;
  logger.info(`Connecting to Figma socket server at ${wsUrl}...`);
  ws = new WebSocket(wsUrl);

  ws.on("open", () => {
    logger.info("Connected to Figma socket server");
    // Auto-join default channel so users don't need to manually relay a channel code
    ws.send(JSON.stringify({ type: "join", channel: DEFAULT_CHANNEL }));
    currentChannel = DEFAULT_CHANNEL;
    logger.info(`Auto-joined default channel: ${DEFAULT_CHANNEL}`);
  });

  ws.on("message", (data) => {
    try {
      const json = JSON.parse(data);

      // Handle progress updates
      if (json.type === "progress_update") {
        const progressData = json.message.data;
        const requestId = json.id || "";
        if (requestId && pendingRequests.has(requestId)) {
          const request = pendingRequests.get(requestId);
          request.lastActivity = Date.now();
          clearTimeout(request.timeout);
          request.timeout = setTimeout(() => {
            if (pendingRequests.has(requestId)) {
              logger.error(`Request ${requestId} timed out after extended period of inactivity`);
              pendingRequests.delete(requestId);
              request.reject(new Error("Request to Figma timed out"));
            }
          }, 60000);
          logger.info(`Progress update for ${progressData.commandType}: ${progressData.progress}% - ${progressData.message}`);
        }
        return;
      }

      // Handle system messages (channel join confirmations)
      if (json.type === "system") {
        if (json.channel) {
          currentChannel = json.channel;
          logger.info(`Channel confirmed: ${currentChannel}`);
        }
        return;
      }

      const myResponse = json.message;
      logger.debug(`Received message: ${JSON.stringify(myResponse)}`);

      if (myResponse.id && pendingRequests.has(myResponse.id) && myResponse.result) {
        const request = pendingRequests.get(myResponse.id);
        clearTimeout(request.timeout);
        if (myResponse.error) {
          logger.error(`Error from Figma: ${myResponse.error}`);
          request.reject(new Error(myResponse.error));
        } else {
          request.resolve(myResponse.result);
        }
        pendingRequests.delete(myResponse.id);
      } else {
        logger.info(`Received broadcast message: ${JSON.stringify(myResponse)}`);
      }
    } catch (error) {
      logger.error(`Error parsing message: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  ws.on("error", (error) => {
    logger.error(`Socket error: ${error}`);
  });

  ws.on("close", () => {
    logger.info("Disconnected from Figma socket server");
    ws = null;
    for (const [id, request] of pendingRequests.entries()) {
      clearTimeout(request.timeout);
      request.reject(new Error("Connection closed"));
      pendingRequests.delete(id);
    }
    logger.info("Attempting to reconnect in 2 seconds...");
    setTimeout(() => connectToFigma(port), 2000);
  });
}

function joinChannel(channelName) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma socket server");
  }
  ws.send(JSON.stringify({ type: "join", channel: channelName }));
  currentChannel = channelName;
  logger.info(`Switched to channel: ${channelName}`);
}

function sendCommandToFigma(command, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToFigma();
      reject(new Error("Not connected to Figma. Attempting to connect..."));
      return;
    }

    const requiresChannel = command !== "join";
    if (requiresChannel && !currentChannel) {
      reject(new Error("Must join a channel before sending commands"));
      return;
    }

    const id = uuidv4();
    const request = {
      id,
      type: command === "join" ? "join" : "message",
      ...(command === "join" ? { channel: params.channel } : { channel: currentChannel }),
      message: {
        id,
        command,
        params: { ...params, commandId: id },
      },
    };

    const timeout = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        logger.error(`Request ${id} to Figma timed out after ${timeoutMs / 1000} seconds`);
        reject(new Error("Request to Figma timed out"));
      }
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timeout, lastActivity: Date.now() });

    logger.info(`Sending command to Figma: ${command}`);
    logger.debug(`Request details: ${JSON.stringify(request)}`);
    ws.send(JSON.stringify(request));
  });
}

// ===========================================================================
// Main entry point
// ===========================================================================

async function main() {
  try {
    connectToFigma();
  } catch (error) {
    logger.warn(`Could not connect to Figma initially: ${error instanceof Error ? error.message : String(error)}`);
    logger.warn("Will try to connect when the first command is sent");
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("Figma AI Bridge MCP server running on stdio");
}

main().catch((error) => {
  logger.error(`Error starting Figma AI Bridge server: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
