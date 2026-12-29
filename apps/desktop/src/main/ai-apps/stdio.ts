// This process owns stdin and stdout. It never loads the GUI, opens a script file or decides what to share.
import { createConnection, type Socket } from "node:net";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Reply } from "../../shared/channels/ai-apps.ts";
import { tools, type Tool } from "./tools.ts";
import { receive, socketPath } from "./wire.ts";

const offline = "No script is connected. In Cold Open choose Tools > AI Apps, start sharing one script and allow the connection.";

/** Keep one connection per client so approval ends when the AI app closes it. */
export class Connection {
  private socket?: Socket;
  private queue = Promise.resolve();
  private generation = 0;
  private closed = false;
  private answer?: (reply: Reply) => void;
  private readonly profile: string;
  constructor(profile: string) { this.profile = profile; }

  request(name: Tool, args: unknown): Promise<Reply> {
    const generation = this.generation;
    const reply = this.queue.then(() => {
      if (this.closed || generation !== this.generation) return { error: offline };
      return this.exchange({ name, args });
    });
    this.queue = reply.then(() => undefined, () => undefined);
    return reply;
  }

  private exchange(call: unknown): Promise<Reply> {
    return new Promise(resolve => {
      if (!this.socket || this.socket.destroyed) {
        const socket = this.socket = createConnection(socketPath(this.profile));
        const ended = () => {
          if (this.socket !== socket) return;
          this.disconnect(offline);
        };
        socket.on("error", ended);
        socket.on("close", ended);
        receive(socket, reply => { if (this.socket === socket) this.answer?.(reply as Reply); });
      }
      const timer = setTimeout(() => {
        this.disconnect("Cold Open did not respond. Check for a connection request in the script window.");
      }, 75_000);
      this.answer = reply => { clearTimeout(timer); this.answer = undefined; resolve(reply); };
      this.socket.write(JSON.stringify(call) + "\n");
    });
  }

  // Queued requests belong to the same approval. Never replay one in another script,
  // or ask again automatically if the writer denied the first request.
  private disconnect(error: string) {
    this.generation++;
    const old = this.socket;
    this.socket = undefined;
    old?.destroy();
    this.answer?.({ error });
  }

  close() {
    this.closed = true;
    this.disconnect(offline);
  }
}

export function makeServer(connection: Pick<Connection, "request">, version: string) {
  const server = new McpServer({ name: "cold-open", version }, { capabilities: { tools: {} } });
  for (const name of Object.keys(tools) as Tool[]) {
    const { title, description, schema } = tools[name];
    const proposal = name === "propose_edit" || name === "propose_scene_move";
    server.registerTool(`cold_open_${name}`, {
      title, description, inputSchema: schema,
      annotations: { readOnlyHint: !proposal && name !== "focus", destructiveHint: false,
        idempotentHint: !proposal, openWorldHint: false },
    }, async (args: unknown): Promise<CallToolResult> => {
      const reply = await connection.request(name, args);
      if ("error" in reply) return { isError: true, content: [{ type: "text", text: reply.error }] };
      return { content: [{ type: "text", text: JSON.stringify(reply.data) }], structuredContent: reply.data };
    });
  }
  return server;
}

export async function serve(profile: string, version: string): Promise<void> {
  const connection = new Connection(profile);
  const handle = serveStdio(() => makeServer(connection, version));
  await new Promise<void>(resolve => {
    const stop = () => resolve();
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  connection.close();
  await handle.close();
}
