import { WebSocket } from 'ws';

// Node's and jsdom's WebSockets both come from undici, whose events clash with
// the jsdom environment's Event class. `ws` is just as real a client.
globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
