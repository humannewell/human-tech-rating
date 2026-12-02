/**
 * OpenSSF Scorecard client — signal source for criteria F9/F10/F11
 * (RUBRIC-v0.1 §2, rulings G3 + G4, R4 ingestion-dark semantics).
 *
 * What this module does: fetch + parse the Scorecard REST result and surface
 * per-check signals.
 *
 * What it deliberately does NOT do: F1-style verdicts. Degradation is
 * documented and typed:
 *  - 404                -> { available: false, reason: "ingestion-dark: no Scorecard run exists" }
 *                          (rubric G4/R4: never a silent pass/fail — organicmaps-class case)
 *  - network failure    -> { available: false, reason: "unreachable" } — distinguishable
 *                          from 404 so reports can say why the signal is dark.
 *
 * Criterion mapping (signals only — verdict logic lives in the report layer):
 *  - Security-Policy            -> F9 signal. Scorecard's check includes
 *                                  ORG-level .github discovery; that behavior
 *                                  is canonical per G4, and we inherit it.
 *  - Maintained                 -> F10 input
 *  - Dependency-Update-Tool     -> F10 input
 *  - Signed-Releases            -> F11 input (per G3: F11's verdict logic —
 *                                  release-channel detection, APK signing
 *                                  schemes, provenance — stays in the report
 *                                  layer; Scorecard is one input, not the check)
 *  - SBOM                       -> F11 input
 */

import { ok, dark, type Signal } from '../types.js';

// ---------------------------------------------------------------------------
// Result shapes (subset of the Scorecard REST JSON that we consume)
// ---------------------------------------------------------------------------

export interface ScorecardCheck {
  name: string;
  score: number | null;
  reason: string | null;
}

export interface ScorecardData {
  score: number | null;
  date: string | null;
  repo: string | null;
  checks: ScorecardCheck[];
}

export type ScorecardDarkReason = 'ingestion-dark: no Scorecard run exists' | 'unreachable';

export type ScorecardOutcome =
  | { available: true; data: ScorecardData; host: string }
  | { available: false; reason: ScorecardDarkReason; detail?: string };

export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

export interface ScorecardFetchOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

const HOSTS = ['api.securityscorecards.dev', 'api.scorecard.dev'] as const;

export function scorecardUrl(host: string, platform: string, org: string, repo: string): string {
  return `https://${host}/projects/${encodeURIComponent(platform)}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
}

// ---------------------------------------------------------------------------
// Parsing (pure — unit-tested with fixture JSON, no network)
// ---------------------------------------------------------------------------

/**
 * Parse a Scorecard REST response body. Returns null for malformed bodies
 * (the caller maps that to an unavailable outcome, never to a score).
 */
export function parseScorecardResult(raw: string): ScorecardData | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as Record<string, unknown>;

  const checks: ScorecardCheck[] = [];
  if (Array.isArray(o.checks)) {
    for (const c of o.checks) {
      if (typeof c !== 'object' || c === null) continue;
      const cc = c as Record<string, unknown>;
      checks.push({
        name: typeof cc.name === 'string' ? cc.name : 'unknown',
        score: typeof cc.score === 'number' ? cc.score : null,
        reason: typeof cc.reason === 'string' ? cc.reason : null,
      });
    }
  }

  const repo = typeof o.repo === 'object' && o.repo !== null ? (o.repo as Record<string, unknown>) : null;
  return {
    score: typeof o.score === 'number' ? o.score : null,
    date: typeof o.date === 'string' ? o.date : null,
    repo: typeof repo?.name === 'string' ? repo.name : null,
    checks,
  };
}

export function getCheck(data: ScorecardData, name: string): ScorecardCheck | null {
  return data.checks.find((c) => c.name === name) ?? null;
}

// ---------------------------------------------------------------------------
// Fetching (injectable fetch — tests use fakes, never the network)
// ---------------------------------------------------------------------------

export async function fetchScorecardResult(
  platform: string,
  org: string,
  repo: string,
  opts: ScorecardFetchOptions = {},
): Promise<ScorecardOutcome> {
  const doFetch = opts.fetch ?? defaultFetchLike(opts.timeoutMs ?? 15000);
  let lastError: string | null = null;
  let saw404 = false;

  for (const host of HOSTS) {
    const url = scorecardUrl(host, platform, org, repo);
    let res: { ok: boolean; status: number; text: () => Promise<string> };
    try {
      res = await doFetch(url);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      continue;
    }
    if (res.status === 404) {
      saw404 = true;
      continue; // fall through to the fallback host before declaring dark
    }
    if (!res.ok) {
      lastError = `HTTP ${res.status} from ${host}`;
      continue;
    }
    const data = parseScorecardResult(await res.text());
    if (data === null) {
      lastError = `malformed response body from ${host}`;
      continue; // junk body from this host — try the fallback
    }
    return { available: true, data, host };
  }

  if (saw404) {
    // Both hosts confirm: no Scorecard run exists for this project.
    // R4/G4: ingestion-dark is surfaced, never folded into a score.
    return { available: false, reason: 'ingestion-dark: no Scorecard run exists' };
  }
  return { available: false, reason: 'unreachable', ...(lastError !== null ? { detail: lastError } : {}) };
}

function defaultFetchLike(timeoutMs: number): FetchLike {
  return async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      return { ok: res.ok, status: res.status, text: () => res.text() };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------
// Signal mapping (F9/F10/F11 inputs)
// ---------------------------------------------------------------------------

const CHECK_FOR = {
  securityPolicy: 'Security-Policy',
  maintained: 'Maintained',
  dependencyUpdateTool: 'Dependency-Update-Tool',
  signedReleases: 'Signed-Releases',
  sbom: 'SBOM',
} as const;

export interface ScorecardSignals {
  /** Aggregate Scorecard score (0–10). Context, not a verdict. */
  overall: Signal<number | null>;
  /** F9 signal — Security-Policy check (org-level discovery per G4). */
  securityPolicy: Signal<number | null>;
  /** F10 input — Maintained check. */
  maintained: Signal<number | null>;
  /** F10 input — Dependency-Update-Tool check. */
  dependencyUpdateTool: Signal<number | null>;
  /** F11 input — Signed-Releases check (verdict per G3 stays in report layer). */
  signedReleases: Signal<number | null>;
  /** F11 input — SBOM check. */
  sbom: Signal<number | null>;
}

export function mapToSignals(outcome: ScorecardOutcome): ScorecardSignals {
  if (!outcome.available) {
    const reason = outcome.detail !== undefined ? `${outcome.reason} (${outcome.detail})` : outcome.reason;
    return {
      overall: dark(reason),
      securityPolicy: dark(reason),
      maintained: dark(reason),
      dependencyUpdateTool: dark(reason),
      signedReleases: dark(reason),
      sbom: dark(reason),
    };
  }

  const check = (name: string): Signal<number | null> => {
    const c = getCheck(outcome.data, name);
    return c === null ? dark(`check not present in Scorecard run: ${name}`) : ok(c.score);
  };

  return {
    overall: ok(outcome.data.score),
    securityPolicy: check(CHECK_FOR.securityPolicy),
    maintained: check(CHECK_FOR.maintained),
    dependencyUpdateTool: check(CHECK_FOR.dependencyUpdateTool),
    signedReleases: check(CHECK_FOR.signedReleases),
    sbom: check(CHECK_FOR.sbom),
  };
}
