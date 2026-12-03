---
title: A bearer-token prompt on the rooms site means a stray token-mode web server holds the port
author: Chris
date: 2026-12-03
branch: feat/256-read-cursor
id: l-8e7a61b2
scope: repo
status: active
src: agent
touches:
  - ".serena/project.yml"
---

## Decided
If rooms.rewritelabs.io asks for a bearer token instead of offering "Sign in with GitHub", look first at what is serving port 5173. A second rooms-web started by hand in token mode keeps the port. The SigilStack_rooms-web service, which runs cookie mode, then fails to start on every retry. Stop the stray process and restart the service task.

## Tried and ruled out
- Service config: .sigil/service.json already sets rooms_web.auth_mode to cookie, and the dry-run plan passes --auth-mode cookie.
- Browser or Cloudflare Access state: the token form comes from the page's own config load, not from a sign-in.

## Watch out
- A config.json with no authMode means token mode, so the stray server's reply looks valid.
- The stray process can belong to another or elevated session, which hides its command line and owner. It needs an admin shell to stop.
- `sigil service status` reports rooms-web as Running even while every start fails, because the supervisor itself stays up.

In the code:
- packages/sigil-rooms-web/src/config.ts (loadConfig falls back to token)
- packages/sigil-rooms-web/serve/server.mjs (the server's default authMode is token)
- Check: curl http://127.0.0.1:5173/config.json should return {"authMode":"cookie"}
- Error log: .sigil/logs/rooms-web.err.log shows "listen EADDRINUSE: address already in use 127.0.0.1:5173"
- Fix: Stop-Process -Id <pid on 5173> -Force; Restart-ScheduledTask -TaskName SigilStack_rooms-web
