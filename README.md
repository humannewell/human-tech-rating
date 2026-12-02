# human-tech-rating

Scanner for the [humannewell Human-Tech Registry](https://humannewell.org/registry) —
automated human-tech criteria for OSS repositories.

**Status: Phase 2 — under active development.** The rubric (v0.1, frozen) and the
manual-assessment registry are live; this scanner automates the machine-checkable
subset. Not yet functional — nothing here produces assessments you can rely on yet.

- Rubric spec: CC-BY 4.0 — https://humannewell.org/registry/about/
- Scanner code: MIT (this repo)
- The badge is served live from humannewell.org; copies are not valid attestations.

## Development

Requires Node >= 20 and pnpm.

```sh
pnpm install
pnpm typecheck   # tsc --noEmit (strict)
pnpm test        # vitest run — unit tests only, no network access needed
```

### Engines

- `src/engines/license.ts` — criterion **F1**. Scans a local repo for license
  files (LICENSE/COPYING variants, `LICENSES/` dir per REUSE) plus manifest
  declarations (package.json / pyproject.toml / Cargo.toml). SPDX identification
  via a bundled fingerprint table of common license texts — no ScanCode
  dependency in v0.1. Emits R1 semantics: BUSL annotated as *source-available
  (not OSI-approved)*, custom licenses annotated with the first URL, multi-license
  repos annotated with the component list, and `identified: false` when nothing
  is found.
- `src/engines/scorecard.ts` — signal source for **F9/F10/F11**. Client for the
  OpenSSF Scorecard REST API (`api.securityscorecards.dev`, fallback
  `api.scorecard.dev`). A 404 from both hosts yields
  `ingestion-dark: no Scorecard run exists` (R4/G4: documented degradation,
  never a silent pass/fail); network failure yields `unreachable` so the two
  are distinguishable in reports. Verdict logic for F11 stays in the report
  layer (G3) — this module only reports signals.

Tests use vitest with inline fixtures and temp directories; the Scorecard
client takes an injectable `fetch`, so no test touches the network.
