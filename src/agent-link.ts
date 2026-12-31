// Durable Object that holds the home speed-agent's persistent outbound WebSocket.
// The agent connects once and keeps it open; the Worker asks this DO to push a
// "run test" command down that socket on demand — true push, no polling, and no
// inbound exposure to the home network (the socket is outbound from home).
//
// The socket is held through the WebSocket Hibernation API. With a plain
// `accept()` the object has to stay in memory for as long as the socket is
// open, which for this link is always, and that whole time is billed as
// duration. A hibernatable socket stays connected while the object is evicted;
// it is woken only when there is something to do (a command to push, a new
// connection). Nothing is therefore kept in instance fields: the sockets are
// asked for each time, and the little state there is rides on the socket itself.

import type { Env } from "./db";

// The agent's heartbeat and its reply. The agent sends exactly this text every
// 30s and treats any frame coming back as proof the link is alive end-to-end (a
// half-open socket would never get one, which is how it detects a dead link
// after a deploy and reconnects). The runtime answers it without waking the object.
const PING = JSON.stringify({ cmd: "ping" });
const PONG = JSON.stringify({ cmd: "pong" });

const OPEN = 1; // WebSocket.readyState

export class AgentLink {
  state: DurableObjectState;
  env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // The agent's current socket: the most recently connected one that is open.
  // (A replaced socket can still be listed for a moment while it closes.)
  private current(): { ws: WebSocket; connectedAt: number } | null {
    let best: { ws: WebSocket; connectedAt: number } | null = null;
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== OPEN) continue;
      const connectedAt = Number((ws.deserializeAttachment() as { connectedAt?: number } | null)?.connectedAt) || 0;
      if (!best || connectedAt >= best.connectedAt) best = { ws, connectedAt };
    }
    return best;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // The agent upgrades here to establish the long-lived link.
    if (url.pathname === "/connect") {
      if (req.headers.get("upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      // Replace any stale socket with the new one.
      for (const old of this.state.getWebSockets()) {
        try { old.close(1000, "replaced"); } catch { /* ignore */ }
      }
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ connectedAt: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }

    // Worker → DO: is the agent currently linked?
    if (url.pathname === "/connected") {
      const cur = this.current();
      return Response.json({ connected: !!cur, connectedAt: cur?.connectedAt ?? 0 });
    }

    // Worker → DO: push a command to the agent (e.g. run a speed test).
    if (url.pathname === "/push" && req.method === "POST") {
      const cur = this.current();
      if (!cur) return Response.json({ ok: false, reason: "agent_offline" }, { status: 503 });
      try {
        cur.ws.send(await req.text());
        return Response.json({ ok: true });
      } catch {
        try { cur.ws.close(1011, "send failed"); } catch { /* ignore */ }
        return Response.json({ ok: false, reason: "send_failed" }, { status: 503 });
      }
    }

    return new Response("not found", { status: 404 });
  }

  // Anything the agent sends other than the exact heartbeat text above lands
  // here. A ping that is worded slightly differently still gets its pong.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let msg: { cmd?: string } | null = null;
    try { msg = JSON.parse(typeof message === "string" ? message : ""); } catch { return; }
    if (msg?.cmd === "ping") {
      try { ws.send(PONG); } catch { /* ignore */ }
    }
  }

  // The agent closed the link: complete the closing handshake. (1005/1006/1015
  // describe a close that carried no code; they can't be sent back.)
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
      else ws.close();
    } catch { /* already closed */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, "error"); } catch { /* already closed */ }
  }
}
