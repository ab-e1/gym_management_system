---
title: Run the tests with --parallel=1; a module mock of the database leaks into every later test file otherwise
author: Ab-e1
date: 2026-12-02
branch: fix/omnibar-current-membership
cost: { minutes: 8, tokens: 205630 }
id: l-35377057
scope: repo
status: active
src: agent
touches:
  - docs/reviews/2026-12-02-full-code-review.md
  - CLAUDE.md
  - package.json
  - src/tests/unit/login.service.test.ts
  - src/tests/unit/sms.test.ts
---

## Decided
The full suite must run with `bun test --parallel=1`, which runs each test file in its own process. That gives 517 passing tests (2026-12-02).

## Tried and ruled out
- `bun test --maxConcurrency=1` (the command CLAUDE.md gave): it only limits how many tests run at once inside one file, and it does not isolate files. It reports 200 tests and 15 failures.
- Plain `bun test` (the package.json script) gives the same 200 tests and 15 failures.

## Watch out
`mock.module()` in bun replaces a module for the whole process. Once one unit test file mocks the database connection, every integration and e2e file that runs after it in that process gets the fake. Each one fails in beforeAll with "connection.insert is not a function", and its tests are skipped without being counted, so the total test count drops instead of showing failures. If the test count suddenly falls, look for a new `mock.module` first. Only mock external network boundaries such as SMS. Never mock the database module.

In the code: src/tests/unit/login.service.test.ts:76 mocks ../../config/connection.ts; src/tests/unit/sms.test.ts also uses mock.module. The wrong command is at CLAUDE.md:113 and the script is in package.json "test".
