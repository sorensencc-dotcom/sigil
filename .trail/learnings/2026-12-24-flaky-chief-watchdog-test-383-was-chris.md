---
title: "Flaky chief watchdog test (#383) was the test killing itself with PID 0"
author: Chris
date: 2026-12-24
branch: t3/fix-383-chief-watchdog-flake
cost: { minutes: 1, tokens: 2493 }
id: l-6f50bf77
scope: repo
status: active
src: agent
touches:
  - tests/chief-watchdog.test.mjs
  - scripts/chief-watchdog.ps1
---

## Decided
Parse PID files into a positive integer or null. Never pass a raw Number() of file text to process.kill.

Why: the watchdog's Set-Content creates chief.pid before writing it. Number('') is 0, and on Windows process.kill(0, 'SIGTERM') terminates the calling process: exit 1, no output, no exit handler. In node --test the whole file fails with only 'test failed', and the fake daemon is left as an orphan.

## Tried and ruled out
Node 24 native crash (the issue's guess): Node 22.24.0 dies the same way when the empty read is forced.

## Watch out
A second empty read made the respawn assertion pass falsely (0 differs from the first PID).
