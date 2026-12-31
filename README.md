# Meeting minutes (`meeting-minutes` `0.10.2`)

Structured meeting notes, decisions, follow-ups, inline live audio recording, multi-format audio file upload, and bundled agent/MCP skills for hosted Cadence workspaces.

## Architecture & Contracts

- **Bridge receiver**: `@cadence/app-kit@0.8.2` (`createScreenBridge`) vendored from the signed [Cadence `v0.7.0-beta.2` toolchain](https://github.com/favcrm/cadence/releases/tag/v0.7.0-beta.2) (`app-kit/` + `app-kit.lock.json`), accepting `["screen.v2", "screen-records.v1", "screen-locale.v1", "screen-audio.v2"]` and emitting `{ v: 2, op: "leave", unsaved }`. A timed-out summary suggestion leaves manual editing and Save available.
- **Shared screen components & styling**: `@cadence/screen-ui@1.0.0` (`.cadence-ui/cadence-screen-ui-1.0.0.tgz` + `screen-ui.lock.json`).
- **Screen assets**: Static framework/client partition (`app/screens/minutes/runtime.js`, `client.js`, `minutes.css`, `screens.json`) declaring `contract: "app-screens/v2"`, `host_contract: "screen-records.v1"`, `may: ["records.call"]`, and sections `All meetings` (`?minutes=all`), `New meeting` (`?minutes=new`), and `Follow-ups` (`?minutes=followups`).
- **Dedicated full-page views (`CMM-13`)**:
  - **New meeting (`NewMeetingPage`)**: Dedicated full-page workspace with zero drawers or modals — 1-click inline live recording (`screen-audio.v2` streaming voice level meter, segment counters, inline title/attendees, live transcript, and 1-click `End meeting & save`), drag-and-drop multi-format audio upload, and paste transcript mode.
    When an audio segment fails, the transcript stays visible but cannot be saved until the failed segments are recovered. Retry or discard the capture.
  - **Meeting detail (`MeetingDetailPage`)**: Dedicated full-page detail view (`← All meetings`, inline title rename, `Summary | Decisions & Follow-ups | Transcript | History` tabs, and full-page editor).
  - **Draft review**: On a compatible hosted board, draft minutes from a saved transcript with the workspace text model. Inspect source lines, edit or exclude entries, and request owner approval if you cannot save. A changed transcript requires reconfirmation; it does not overwrite approved minutes.
  - **Transcript size**: New and Edit measure the complete save request against the app's 48 KiB record save limit (other screen verbs keep the 16 KiB limit). If it does not fit, no write is sent, auto-checkpointing enters a visible paused/error state, and the full transcript remains available to copy or split.
- **App-owned logical storage**: `app/app-storage.json` (`app-storage/v1`, `record_kind: "meeting"`, `default_table: "meetings"`) + `app/storage/001-initial.json`.
  - User-provided titles (`title_source: "user"`) take precedence over generated headings and are protected against downgrade to `"generated"` in both the client and `record_write_schema`.
  - Missing follow-up owners or due dates remain `null` (`Unassigned` / `No due date`) and are never fabricated.
- **Bilingual UI**: Full English (`en`) and written Traditional Chinese (`zh-HK` / `zh-TW`) parity.
- **Agent & MCP skills (`app/skills/` + `app/app-chat.json`)**:
  - `minutes-consolidation`, `transcript-intake`, and `followup-management` skill packages discoverable via `app_describe` and readable via `app_skill` across hosted chat, CLI, and `/mcp/workspace`.
  - Consolidation can use explicit user corrections in the draft summary and follow-ups while keeping the captured transcript unchanged. Decisions still require a supporting transcript quote, and the update waits for owner approval.
  - `app-chat/v1` contexts aligned with all three screen navigation sections (`all`, `new`, `followups`).

## Commands

```bash
pnpm install --frozen-lockfile
pnpm run typecheck        # tsc --noEmit
pnpm run build            # build app/screens/minutes/* with pinned provenance
pnpm run verify           # offline screen/SDK/AST authority check
pnpm test                 # unit + contract + OIDC publisher dry-run tests
pnpm run dev              # synthetic localhost preview (http://localhost:3187/dev/preview/)
sh scripts/pre-push       # full local gate including archive determinism check
```

## Native vs Hosted Check

The app requires `app-storage: [1]`, which is hosted-only. Run `cadence app check app --json` with a released Cadence validator that recognizes `minutes.review`. The only accepted native refusal is the missing `app-storage` contract; CI and publishing fail on every other refusal. The hosted release check separately verifies compatibility on the destination.
