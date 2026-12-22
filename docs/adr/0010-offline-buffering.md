# 10. The app buffers while the daemon is down

Status: accepted (2026-12-12)

## Decision
- The app keeps a small buffer, reconnects silently and sends the buffer once connected.
- It warns once in the console.
  - Revised in #235: once for each reason. A daemon that refuses the app closes the socket with a reason, which the app prints instead of "can't reach the daemon" (`#warnRefused` in `connection.ts`), since telling someone to start a daemon that is running helps nobody. The app keeps retrying, so it connects once a matching daemon runs on the port.
- Startup order of app and daemon doesn't matter.
