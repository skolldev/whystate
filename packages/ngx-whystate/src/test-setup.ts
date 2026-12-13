import { WebSocket } from 'ws';

// Node's and jsdom's WebSockets both come from undici, whose events clash with
// the jsdom environment's Event class. `ws` is just as real a client.
globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;

// Each test starts as a fresh browser tab: a new session, whose store instance
// ids start at #1. Session storage, where the app keeps both across reloads,
// would otherwise carry over between the tests of a spec file.
beforeEach(() => sessionStorage.clear());
