import { describe, expect, it } from 'vitest';
import {
  fetchScorecardResult,
  getCheck,
  mapToSignals,
  parseScorecardResult,
  scorecardUrl,
  type FetchLike,
  type ScorecardOutcome,
} from './scorecard.js';

// ---------------------------------------------------------------------------
// Fixture: real-shaped Scorecard REST result
// ---------------------------------------------------------------------------

const SCORECARD_FIXTURE = JSON.stringify({
  repo: { name: 'github.com/organicmaps/organicmaps' },
  score: 6.3,
  date: '2026-11-20',
  metadata: { start_time: '2026-11-20T00:00:00Z' },
  scorecard: { version: 'v5.1.1', commit: 'abc123def456' },
  checks: [
    { name: 'Maintained', score: 10, reason: '30 commit(s) out of the last 75 within the past 90 days' },
    { name: 'Security-Policy', score: 10, reason: 'security policy file detected' },
    { name: 'Dependency-Update-Tool', score: 10, reason: 'update tool detected' },
    { name: 'Signed-Releases', score: 0, reason: 'no GitHub releases found' },
    { name: 'SBOM', score: 0, reason: 'no SBOM data found' },
    { name: 'CI-Tests', score: 7, reason: '15 out of 20 merged PRs merged/changed CI-tested code' },
    { name: 'Code-Review', score: 5, reason: 'some reviews' },
  ],
});

const URL_PRIMARY = scorecardUrl('api.securityscorecards.dev', 'github.com', 'organicmaps', 'organicmaps');
const URL_FALLBACK = scorecardUrl('api.scorecard.dev', 'github.com', 'organicmaps', 'organicmaps');

function fakeFetch(routes: Record<string, { status: number; body: string } | 'throw'>): FetchLike {
  return async (url) => {
    const route = routes[url];
    if (route === undefined || route === 'throw') throw new Error('ECONNREFUSED');
    if (typeof route === 'string') throw new Error('ECONNREFUSED');
    return { ok: route.status >= 200 && route.status < 300, status: route.status, text: async () => route.body };
  };
}

// ---------------------------------------------------------------------------
// scorecardUrl
// ---------------------------------------------------------------------------

describe('scorecardUrl', () => {
  it('builds the REST project URL', () => {
    expect(scorecardUrl('api.securityscorecards.dev', 'github.com', 'ossf', 'scorecard')).toBe(
      'https://api.securityscorecards.dev/projects/github.com/ossf/scorecard',
    );
  });
});

// ---------------------------------------------------------------------------
// parseScorecardResult — pure parser, fixture JSON
// ---------------------------------------------------------------------------

describe('parseScorecardResult', () => {
  it('parses a real-shaped result: overall score, checks with name/score/reason', () => {
    const data = parseScorecardResult(SCORECARD_FIXTURE);
    expect(data).not.toBeNull();
    expect(data?.score).toBe(6.3);
    expect(data?.repo).toBe('github.com/organicmaps/organicmaps');
    expect(data?.date).toBe('2026-11-20');
    expect(data?.checks).toHaveLength(7);
    const maintained = getCheck(data as NonNullable<typeof data>, 'Maintained');
    expect(maintained?.score).toBe(10);
    expect(maintained?.reason).toContain('commit(s)');
  });

  it('returns null for a malformed body', () => {
    expect(parseScorecardResult('not json at all {')).toBeNull();
    expect(parseScorecardResult('')).toBeNull();
    expect(parseScorecardResult('42')).toBeNull();
    expect(parseScorecardResult('"a string"')).toBeNull();
  });

  it('tolerates a 404-style error body without checks (score/checks null-safe)', () => {
    const data = parseScorecardResult('{"error": "not found"}');
    expect(data?.score).toBeNull();
    expect(data?.checks).toEqual([]);
  });

  it('keeps checks with non-numeric scores as null rather than crashing', () => {
    const data = parseScorecardResult(JSON.stringify({ score: 5, checks: [{ name: 'X' }, { name: 'Y', score: 8 }] }));
    expect(data?.checks[0]?.score).toBeNull();
    expect(data?.checks[1]?.score).toBe(8);
  });
});

// ---------------------------------------------------------------------------
// mapToSignals — F9/F10/F11 signal mapping
// ---------------------------------------------------------------------------

describe('mapToSignals', () => {
  it('maps checks to F9/F10/F11 signals from an available result', () => {
    const outcome: ScorecardOutcome = {
      available: true,
      data: parseScorecardResult(SCORECARD_FIXTURE) as NonNullable<ReturnType<typeof parseScorecardResult>>,
      host: 'api.securityscorecards.dev',
    };
    const s = mapToSignals(outcome);
    expect(s.overall).toEqual({ available: true, value: 6.3 });
    expect(s.securityPolicy).toEqual({ available: true, value: 10 }); // F9 signal (G4 org-level canonical)
    expect(s.maintained).toEqual({ available: true, value: 10 }); // F10
    expect(s.dependencyUpdateTool).toEqual({ available: true, value: 10 }); // F10
    expect(s.signedReleases).toEqual({ available: true, value: 0 }); // F11 input only
    expect(s.sbom).toEqual({ available: true, value: 0 }); // F11 input only
  });

  it('marks a missing check unavailable with a named reason (not a silent 0)', () => {
    const partial = JSON.stringify({ score: 7, checks: [{ name: 'Maintained', score: 10, reason: 'ok' }] });
    const outcome: ScorecardOutcome = {
      available: true,
      data: parseScorecardResult(partial) as NonNullable<ReturnType<typeof parseScorecardResult>>,
      host: 'api.securityscorecards.dev',
    };
    const s = mapToSignals(outcome);
    expect(s.maintained.available).toBe(true);
    expect(s.securityPolicy.available).toBe(false);
    expect(s.securityPolicy.reason).toBe('check not present in Scorecard run: Security-Policy');
    expect(s.signedReleases.reason).toBe('check not present in Scorecard run: Signed-Releases');
  });

  it('propagates ingestion-dark reasons to every signal (R4/G4 — never silent)', () => {
    const s = mapToSignals({ available: false, reason: 'ingestion-dark: no Scorecard run exists' });
    for (const key of ['overall', 'securityPolicy', 'maintained', 'dependencyUpdateTool', 'signedReleases', 'sbom'] as const) {
      expect(s[key].available).toBe(false);
      expect(s[key].reason).toBe('ingestion-dark: no Scorecard run exists');
    }
  });

  it('propagates unreachable (with detail) distinct from ingestion-dark', () => {
    const s = mapToSignals({ available: false, reason: 'unreachable', detail: 'ECONNREFUSED' });
    expect(s.overall.reason).toBe('unreachable (ECONNREFUSED)');
    expect(s.sbom.available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fetchScorecardResult — injected fetch, no network
// ---------------------------------------------------------------------------

const PLATFORM = 'github.com';
const ORG = 'organicmaps';
const REPO = 'organicmaps';

describe('fetchScorecardResult', () => {
  it('fetches and parses from the primary host', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({ [URL_PRIMARY]: { status: 200, body: SCORECARD_FIXTURE } }),
    });
    expect(outcome.available).toBe(true);
    if (outcome.available) {
      expect(outcome.host).toBe('api.securityscorecards.dev');
      expect(outcome.data.score).toBe(6.3);
    }
  });

  it('falls back to api.scorecard.dev when the primary 404s', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({
        [URL_PRIMARY]: { status: 404, body: '{"error": "project not found"}' },
        [URL_FALLBACK]: { status: 200, body: SCORECARD_FIXTURE },
      }),
    });
    expect(outcome.available).toBe(true);
    if (outcome.available) expect(outcome.host).toBe('api.scorecard.dev');
  });

  it('falls back when the primary is unreachable (network error)', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({ [URL_PRIMARY]: 'throw', [URL_FALLBACK]: { status: 200, body: SCORECARD_FIXTURE } }),
    });
    expect(outcome.available).toBe(true);
  });

  it('returns ingestion-dark when BOTH hosts 404 (R4/G4 — never silent pass/fail)', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({
        [URL_PRIMARY]: { status: 404, body: 'not found' },
        [URL_FALLBACK]: { status: 404, body: 'not found' },
      }),
    });
    expect(outcome).toEqual({ available: false, reason: 'ingestion-dark: no Scorecard run exists' });
  });

  it('returns unreachable when all hosts fail at the network level (distinct from 404)', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, { fetch: fakeFetch({}) });
    expect(outcome.available).toBe(false);
    if (!outcome.available) {
      expect(outcome.reason).toBe('unreachable');
      expect(outcome.detail).toContain('ECONNREFUSED');
    }
  });

  it('returns unreachable + detail for a 500 from both hosts', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({
        [URL_PRIMARY]: { status: 500, body: 'boom' },
        [URL_FALLBACK]: { status: 503, body: 'down' },
      }),
    });
    expect(outcome.available).toBe(false);
    if (!outcome.available) {
      expect(outcome.reason).toBe('unreachable');
      expect(outcome.detail).toContain('HTTP');
    }
  });

  it('maps a malformed 200 body to unreachable with a malformed-response detail', async () => {
    const outcome = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({
        [URL_PRIMARY]: { status: 200, body: '<html>gateway junk</html>' },
        [URL_FALLBACK]: { status: 200, body: SCORECARD_FIXTURE },
      }),
    });
    // malformed primary -> falls through to the fallback host, which succeeds
    expect(outcome.available).toBe(true);

    const allBad = await fetchScorecardResult(PLATFORM, ORG, REPO, {
      fetch: fakeFetch({
        [URL_PRIMARY]: { status: 200, body: '<html>junk</html>' },
        [URL_FALLBACK]: { status: 200, body: '<html>junk</html>' },
      }),
    });
    expect(allBad.available).toBe(false);
    if (!allBad.available) {
      expect(allBad.reason).toBe('unreachable');
      expect(allBad.detail).toContain('malformed response body');
    }
  });
});
