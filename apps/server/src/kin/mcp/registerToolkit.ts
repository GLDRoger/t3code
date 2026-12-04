import type { Tool, Toolkit } from "effect/ai";
import type * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { toolkitRegistration } from "../../mcp/McpHttpServer.ts";

export const registerToolkit = <Tools extends Record<string, Tool.Any>, E, R>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, E, R>,
) => toolkitRegistration(toolkit, handlers, { concise: true });
