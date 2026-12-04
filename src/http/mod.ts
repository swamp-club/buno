/** HTTP server, WebSocket upgrade and HTTP client (item 46 §3.6). Loaded on first use. */
export { serve, ServeHandlerInfo } from "./serve.ts";
export type { Addr, HttpServer, NetAddr, ServeHandler, ServeOptions, UnixAddr } from "./serve.ts";
export { upgradeWebSocket } from "./websocket.ts";
export type { UpgradeWebSocketOptions, WebSocketUpgrade } from "./websocket.ts";
