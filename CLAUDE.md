# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

A Node.js bot + admin dashboard for WhatsApp reading groups ("RoTaKip"). It sends daily reading polls over WhatsApp (via Baileys, the WhatsApp Web protocol library), records poll votes and free-text reading reports, tracks reading streaks/leagues, and generates report images. Code comments, logs, and the dashboard UI are in Turkish.

Stack: Express 5, MongoDB driver (no ORM), `@whiskeysockets/baileys` for WhatsApp, `node-schedule` for cron jobs, `@napi-rs/canvas` for image generation, `pino` for logging. The frontend is a single static `index.html` (inline `<script>`/`<style>`, no framework, no build step).

## Commands

```bash
npm install     # install dependencies
npm start        # run the bot/server (node server.js)
npm run dev       # run with nodemon (auto-restart on change)
npm test          # node --test — note: no *.test.js files exist in the repo yet
node list-groups.js  # standalone CLI: pairs a fresh WhatsApp session (own QR login, own baileys_auth_info folder) and prints group JIDs; not wired into the main app or package.json scripts
```

There is no lint/build step. Required env vars (`.env`, see `.env.example`): `CONFIG_KEY`, `MONGO_URI`, `DB_NAME`, and in production `BAILEYS_AUTH_ENCRYPTION_KEY` (≥32 chars). Optional: `PORT` (default 3000), `PING_URL`, `MAX_READING_AMOUNT` (default 99999). If `MONGO_URI`/`DB_NAME` are missing, all DB-backed features silently no-op (`isDBEnabled()` guards every call site) rather than failing.

## Architecture

The app is a small number of large, flat CommonJS modules rather than a layered structure:

- **server.js** — the entrypoint and by far the largest file. Contains, in order: process-level noise suppression for libsignal/Baileys decrypt errors (intentional — `process.stderr/stdout.write` overrides and `uncaughtException`/`unhandledRejection` handlers that auto-reconnect the socket on repeated Noise/MAC errors instead of crashing), the Baileys socket lifecycle (`initWhatsAppClient`, `useMongoDBAuthState` for persisting encrypted auth creds in Mongo, pairing-code/QR login, reconnect logic), WhatsApp message/poll-vote handling (`processPollVoteUpdate`, `processReadingMessage` for free-text reading reports), LID↔phone identity resolution, all `node-schedule` cron jobs, the Express dashboard REST API (`/api/*`), and session-cookie based dashboard auth.
- **db.js** — all MongoDB access. Defines the multi-tenant data model (see below), dashboard auth (bcrypt), poll/vote persistence, reading-streak/league calculation, reminder reservation, and index creation. Every exported function is consumed directly by `server.js`.
- **readingSync.js** — `createReadingSync({ db, onPromotion, getGroupConfig, getScope, clearUnresolvedVoterLid })` factory. Converts WhatsApp poll votes and text-reported reading amounts into RoTaKip's own per-group collections (`users_<groupId>`, `readingstatuses_<groupId>`), computes league tier from cumulative "okudum" (read) count, and queues league-promotion congratulations. Runs as a background queue with retry (`MAX_SYNC_ATTEMPTS`), independent of whether the sync target is reachable at vote time.
- **whatsappIdentity.js** — normalization for WhatsApp's two parallel identity schemes: phone-based JIDs (`@s.whatsapp.net`) and privacy LIDs (`@lid` / `@hosted.lid`). Nearly every identity-resolution bug in this codebase traces back to LID vs phone mismatches, so changes touching participant/voter identification should go through these helpers rather than re-deriving ids ad hoc.
- **security.js** — AES-256-GCM encryption (`enc:v1:iv:tag:ciphertext`) for Baileys auth state persisted to Mongo, keyed by `BAILEYS_AUTH_ENCRYPTION_KEY`.
- **readingVoteValidation.js** — shared validation for text-reported reading amounts (`validateTextVoteSelectedOptions`) and ISO date checks; used by both `server.js` and `db.js`.
- **weeklyTableImage.js** / **leagueCongratulationImage.js** — canvas-based (`@napi-rs/canvas`) image rendering for the weekly report table and per-user league-promotion cards; draw on assets in `league-templates/`, `fonts/`, `assets/`.
- **index.html** — the entire admin dashboard (group/poll/automation settings, pairing, reports) as one static file served by Express; edited directly, no bundler.

### Multi-tenancy model

One running process = one WhatsApp session, identified by `CONFIG_KEY`. Within that session, a single WhatsApp account can drive multiple independent **group configs** (`group_configs` collection), each pairing one WhatsApp group with one RoTaKip reading group, with its own poll template and automation schedule. A WhatsApp group and a reading group can each belong to only one active pairing at a time; deleting a pairing stops its automations immediately but keeps historical poll/vote/message data (visible again if the same pair is re-added). Separate `CONFIG_KEY` values run fully isolated bots sharing the same Mongo database.

### Scheduled jobs (all `Europe/Istanbul`, via `node-schedule`)

Daily poll, random-sentence, and Esmaül Hüsna sends use per-group-config times set from the dashboard; weekly reading report fires Saturday 22:30, weekly table image Monday 22:30, pending league congratulations are flushed every minute, and there's a periodic health ping. A send failure in one group config does not stop other group configs' schedules (`runForEnabledGroupConfigs`).

### Text-based reading reports

When enabled per group config, free-text messages like `20`, `20 sayfa`, `20 dakika`, `dün 15 sayfa` are parsed (`parseReadingMessage` in server.js) into reading reports; `0`/`iptal` cancels a report. Processed messages get a ✔️/❌ WhatsApp reaction.

### Ofis Maneviyat mode (per group config)

`features.maneviyatModeEnabled` replaces the configured poll with two fixed daily polls from `maneviyat.POLL_PARTS`: Risale 5–15 pages (single choice) and Kuran 1 / Cevşen 5,10 / Tesbihat 1–5 vakit (multi-select); both saved with `pollMode: 'maneviyat'`. A vote on one poll only changes the fields of the categories that poll covers (`categoriesInOptions`), and a retraction only clears those fields (record deleted when nothing is left). Older option labels are still parsed via `legacyOptions`. `readingSync.js` stores Risale pages in `amount` plus `quranPages`, `cevsenBab`, `tesbihatVakit` (written from 2026-12-11, `TESBIHAT_START_DATE`) and `targetMet`. Scoring matches the RoTaKip site: Risale 15, Kuran 1, Cevşen 10, Tesbihat 5 are equal-weight sections, each scores `min(value/target, 1)`, a day is worth at most 30 points (no carry-over); a user with `quranExempt: true` has Kuran removed from scoring and `targetMet`; Tesbihat is skipped on days before its start date when absent. `features.penaltyEnabled` runs `penaltyJob.js` daily at 02:05 Istanbul, but only sends when the closed reading day is a Sunday: weekly target 210; deficit ≥30 pts → WANTED, >60 pts → BUSTED image (`penaltyImage.js`, WhatsApp profile photo → RoTaKip photo via optional `ROTAKIP_SITE_URL` → silhouette). Poll votes respect the site's `usergroups.readingEditPolicy` (late votes on older polls are ignored, reason `late_vote`). Sent notices are de-duplicated in `penalty_notices`. `POST /api/group-configs/:id/penalty-check` previews (dryRun default) or sends.
