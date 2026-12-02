/**
 * Shared types for the human-tech rating scanner engines.
 *
 * RUBRIC-v0.1 §0: every criterion reports one of the four statuses; the hard
 * gate (F1–F4) gates the badge, coverage criteria are visibility-only.
 */
export type Status = 'PASS' | 'FAIL' | 'N/A' | 'UNVERIFIABLE';

/**
 * Signal<T> — evidence wrapper used by every engine.
 *
 * `available: false` NEVER means pass or fail: it is a degradation state that
 * must be surfaced as UNVERIFIABLE downstream (rubric R4 / G4 — ingestion-dark
 * or unreachable inputs are documented, never silent).
 */
export interface Signal<T> {
  available: boolean;
  value?: T;
  reason?: string;
}

export function ok<T>(value: T): Signal<T> {
  return { available: true, value };
}

export function dark<T>(reason: string): Signal<T> {
  return { available: false, reason };
}
