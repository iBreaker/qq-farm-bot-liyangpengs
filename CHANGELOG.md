# Changelog

## 2026-11-29

- Fix friend-side stealing: `core/src/services/friend/api.ts` `stealHarvest` sent
  `is_all: true`, so the request covered the friend's whole farm; one immature or
  fruitless land made the whole batch fail (`code=1001040 果实被人摘走`) and the
  per-land fallback retries still carried `is_all: true`, so every visit returned
  receipts but no yield. Friend branch now sends `is_all: false`; the own-farm
  harvest path (`core/src/services/farm/api.ts`) intentionally keeps `is_all: true`.
- Guard test `core/tests/friend-steal-is-all.test.js` decodes the real emitted
  request: friend branch must carry `is_all=false`, own-farm must stay `is_all=true`
  (mutation-verified both ways). Core suite 306/306 passed; `npx tsc` rc=0.
- Released 02:08 CST as image `qq-farm-bot:20261129-56cccd9-steal-isall-amd64`
  (ops-config-file `system/linux02-qq-farm-bot/compose.yaml`, image line only,
  commit `4610910`, deploy run `20261129-020208-4610910`); previous image
  `qq-farm-bot:20261123-564a878-illustrated-amd64` kept on Linux02 for rollback.
  Container healthy after apply.
- Consequence of the container recreate: account 1 stopped (`core/client.ts` boots
  with `autoStartAccounts:false`) and the previous one-time WeChat Code was already
  consumed, so the account has been offline since 2026-11-29 02:06:21 CST. The
  stored `login_buffer` no longer authenticates (server rejects the ticket at the
  ManualAuth layer, error code -10), so recovery requires the user to scan a QR
  code. **The account was not back online when this entry was written.**
- Recovery procedure, its hard limits (110 s QR task TTL, `/code` does not return
  `login_buffer`) and the next release's scope are written in
  [release runbook](docs/release-runbook.md).
- Two items of that next-release scope are now implemented but **not released**
  (they must ship in the same release as the account restore):
  - `POST /api/wx-login/tasks/:id/code` also returns `login_buffer`
    (`core/src/controllers/admin/wx-login-routes.ts`), so the recovery helper can
    store a fresh ticket back into 1Password instead of replaying a stale one.
    Guard test `core/tests/wx-login-code-login-buffer.test.js` drives the whole
    task → poll → confirm → code flow and asserts the field is returned.
  - `getNativeWxLoginCode` now closes its socket on every path: the MMTLS
    handshake and the ShortLink request were only closed on success, so a failure
    left the connection open and the process never exited. Guard test
    `core/tests/native-protocol-socket-cleanup.test.js` fails a handshake against
    a local fake MMTLS server and asserts the client socket was destroyed.
  - Both guard tests were run against the unpatched code first (they went red for
    the intended reason) and against the patched code afterwards (green). Core
    suite 308/308, `tsc` rc=0.
- Item 4 of that scope — making up the routine items missed while the account was
  offline — is already satisfied by the 07:30–08:30 rounds: every routine item
  reports `doneToday=true` except the mailbox reward (邮箱奖励), which unlocks at
  10:00 CST. **Nothing turned out to be past its window.**
- Item 3 — refresh the Code, update account 1, start it, read the state back —
  still needs **one user QR scan**, so the release needs a coordinated window.

## 2026-11-23

- Combine upstream `01d6ce9` (ranch improvements) with PR #180 farm illustrated
  auto rewards, including an independent setting and persistent duplicate protection.
- Preserve existing deployment compatibility patches. Add the bounded Linux02
  activation/check entry point; Compose remains managed through ops-config-file.
- Deployment procedure and rollback: [November 23 release](docs/deploy-20261123.md).
- Deployed on Linux02 at 19:55 CST and verified after container restart. Core
  300/300 and web 21/21 passed; existing account/config data preserved. See the
  deployment receipt for image identity, private backup and rollback details.
- Follow-up `564a878`: ranch normal/giant book checks now run on startup and
  every five minutes without notifications; giant reward claims require state
  readback. Deployed 20:17 CST; core 304/304 passed. Live reward delivery awaits
  manual game login after the container recreation. Subsequent 20:18 live validation
  confirmed all three giant tiers automatically claimed, with no pending operation.
