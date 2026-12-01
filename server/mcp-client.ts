/**
 * Minimal MCP client for Wealthfolio's native /mcp endpoint (Streamable HTTP).
 *
 * Handles the initialize handshake, the Mcp-Session-Id header, responses sent
 * either as plain JSON or as an SSE stream, and one automatic reconnect when
 * the server reports an expired session.
 */

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

export class McpClient {
  private sessionId?: string;
  private nextId = 0;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly clientName = "wealthfolio-ibkr-sync"
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) h["Mcp-Session-Id"] = this.sessionId;
    return h;
  }

  private async post(body: unknown): Promise<{ res: Response; text: string }> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { res, text };
  }

  async connect(): Promise<void> {
    this.sessionId = undefined;
    const id = ++this.nextId;
    const { res, text } = await this.post({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: this.clientName, version: "1.0.0" },
      },
    });
    if (!res.ok) {
      throw new Error(`MCP initialize failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    this.sessionId = res.headers.get("mcp-session-id") ?? undefined;
    const msg = extractMessage(text, id);
    if (msg.error) throw new Error(`MCP initialize failed: ${msg.error.message}`);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /**
   * Call a tool and return its payload: structuredContent if present,
   * otherwise the text content parsed as JSON (or the raw text).
   */
  async callTool<T = any>(name: string, args: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = ++this.nextId;
      const { res, text } = await this.post({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });

      if (attempt === 0 && (res.status === 400 || res.status === 404) && /session/i.test(text)) {
        await this.connect();
        continue;
      }
      if (!res.ok) {
        throw new Error(`${name}: HTTP ${res.status} ${text.slice(0, 500)}`);
      }

      const msg = extractMessage(text, id);
      if (msg.error) throw new Error(`${name}: ${msg.error.message}`);

      const result = msg.result ?? {};
      const payload = result.structuredContent ?? parseContent(result.content);
      if (result.isError) {
        const detail = typeof payload === "string" ? payload : JSON.stringify(payload);
        throw new Error(`${name}: ${detail.slice(0, 1000)}`);
      }
      return payload as T;
    }
    throw new Error(`${name}: MCP session could not be re-established`);
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    await fetch(this.url, { method: "DELETE", headers: this.headers() }).catch(() => undefined);
    this.sessionId = undefined;
  }
}

/** Find the JSON-RPC response with the given id in a JSON or SSE body. */
export function extractMessage(text: string, id: number): JsonRpcMessage {
  const candidates = [
    text,
    ...text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim()),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && parsed.id === id) return parsed as JsonRpcMessage;
    } catch {
      // not JSON, try the next candidate
    }
  }
  throw new Error(`No JSON-RPC response for request ${id}: ${text.slice(0, 300)}`);
}

function parseContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const text = content
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
