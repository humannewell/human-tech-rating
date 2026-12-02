/**
 * License engine — criterion F1 (RUBRIC-v0.1 §1, rulings R1 + multi-license).
 *
 * F1: SPDX-identifiable license = PASS. Multi-license repos (LICENSES/ dir,
 * REUSE, hybrid code+content) = PASS with an annotation listing components.
 * BUSL-1.1 = PASS with annotation "source-available (not OSI-approved)".
 * Custom license with file present = PASS with annotation. No license = FAIL.
 *
 * Detection: lightweight normalized-text fingerprinting against the bundled
 * table (src/engines/license-fingerprints.ts) — NO ScanCode dependency in v0.1.
 * Manifest license fields (package.json / pyproject.toml / Cargo.toml) count as
 * secondary evidence. GNU SPDX fields in GitHub etc. are deliberately ignored.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LICENSE_FINGERPRINTS, KNOWN_SPDX_IDS } from './license-fingerprints.js';

// ---------------------------------------------------------------------------
// Public result types (R1 semantics)
// ---------------------------------------------------------------------------

export type Confidence = 'high' | 'medium' | 'low' | 'none';

export type FindingSource =
  | 'license-file'
  | 'licenses-dir'
  | 'pointer-file'
  | 'manifest';

export interface LicenseFinding {
  /** Repo-relative path the evidence came from. */
  path: string;
  source: FindingSource;
  /** SPDX id, "custom", or null when not identified. */
  spdx: string | null;
  confidence: Confidence;
  /** First URL found in a "refer to url" license. */
  url?: string;
  note?: string;
}

export interface LicenseResult {
  /**
   * True when the license is identified (SPX fingerprint match, REUSE
   * SPDX-License-Identifier, or a known manifest expression).
   */
  identified: boolean;
  /**
   * Single SPDX id, a joined AND-expression for multi-license repos, or null.
   */
  spdx: string | null;
  /**
   * R1 annotations: "source-available (not OSI-approved)" for BUSL,
   * custom-license note, multi-license component list. Null when n/a.
   */
  annotation: string | null;
  files: LicenseFinding[];
}

export interface LicenseTextMatch {
  spdx: string;
  confidence: Exclude<Confidence, 'none'>;
  annotation?: string;
}

// ---------------------------------------------------------------------------
// Normalization + similarity primitives
// ---------------------------------------------------------------------------

const MAX_FILE_WORDS = 8000;
const MAX_FILE_BYTES = 256 * 1024;

/** Normalize for fingerprinting: lowercase, 4-digit years -> `year`, non-alnum -> space. */
export function normalizeLicenseText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b(?:19|20)\d{2}\b/g, ' year ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shingles(ws: string[]): Set<string> {
  const out = new Set<string>();
  if (ws.length < 3) {
    if (ws.length > 0) out.add(ws.join(' '));
    return out;
  }
  for (let i = 0; i + 3 <= ws.length; i++) {
    out.add(`${ws[i] ?? ''} ${ws[i + 1] ?? ''} ${ws[i + 2] ?? ''}`);
  }
  return out;
}

/** Dice coefficient over shingle sets (1.0 = identical). */
function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const small = a.size <= b.size ? a : b;
  const big = a.size <= b.size ? b : a;
  let inter = 0;
  for (const s of small) if (big.has(s)) inter++;
  return (2 * inter) / (a.size + b.size);
}

/** Fraction of `a`'s shingles present in `b`. */
function containment(a: Set<string>, b: Set<string>): number {
  if (a.size === 0) return 0;
  let inter = 0;
  for (const s of a) if (b.has(s)) inter++;
  return inter / a.size;
}

// ---------------------------------------------------------------------------
// Fingerprint matching
// ---------------------------------------------------------------------------

function matchFingerprint(fpText: string, fpTruncated: boolean, fileWords: string[], fileShingles: Set<string>, fileText: string): number {
  const entryWords = normalizeLicenseText(fpText).split(' ').filter(Boolean);
  if (entryWords.length < 8) return 0;
  const entryShingles = shingles(entryWords);

  let best = 0;

  // Path 1: aligned-run match. Find the entry's opening needle inside the
  // file, then score the aligned window. Handles preambles (copyright
  // headers, "APPENDIX: How to apply..." blocks) before the license text.
  const needleLens = [Math.min(60, entryWords.length), Math.min(20, entryWords.length)];
  for (const n of needleLens) {
    const needle = entryWords.slice(0, n).join(' ');
    const idx = fileText.indexOf(needle);
    if (idx < 0) continue;
    const startWord = fileText.slice(0, idx).split(' ').filter(Boolean).length;
    const aligned = fileWords.slice(startWord, startWord + entryWords.length);
    const s = dice(entryShingles, shingles(aligned));
    if (s > best) best = s;
    break; // first (longest) needle that hits is the best alignment
  }

  // Path 2: shingle containment. Handles reordered / fragmented texts.
  const a = containment(entryShingles, fileShingles);
  if (a >= 0.85) {
    const b = containment(fileShingles, entryShingles);
    let candidate: number;
    if (fpTruncated && a >= 0.97) {
      // A truncated canonical prefix is (near-)fully contained: the file is
      // the license regardless of the extra content it carries.
      candidate = Math.max(0.95, a);
    } else {
      candidate = a * (b >= 0.5 ? 1 : 0.8);
    }
    if (candidate > best) best = candidate;
  }

  return best;
}

/**
 * Detect the SPDX id of a license text via normalized-text fingerprinting.
 * Returns null when no table entry clears the confidence floor — the caller
 * treats that as a candidate "custom" license.
 */
export function detectLicenseText(raw: string): LicenseTextMatch | null {
  const norm = normalizeLicenseText(raw.slice(0, MAX_FILE_BYTES));
  const words = norm.split(' ').filter(Boolean);
  if (words.length < 8) return null;

  const capped = words.slice(0, MAX_FILE_WORDS);
  const fileText = capped.join(' ');
  const fileShingles = shingles(capped);

  let bestScore = 0;
  let bestEntry: (typeof LICENSE_FINGERPRINTS)[number] | null = null;
  let bestEntryLen = 0;

  for (const fp of LICENSE_FINGERPRINTS) {
    const score = matchFingerprint(fp.text, fp.truncated, capped, fileShingles, fileText);
    if (score <= 0) continue;
    const len = normalizeLicenseText(fp.text).split(' ').filter(Boolean).length;
    if (
      bestEntry === null ||
      score > bestScore + 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 && len > bestEntryLen)
    ) {
      bestScore = score;
      bestEntry = fp;
      bestEntryLen = len;
    }
  }

  if (bestEntry === null) return null;
  const confidence: Exclude<Confidence, 'none'> =
    bestScore >= 0.93 ? 'high' : bestScore >= 0.85 ? 'medium' : bestScore >= 0.7 ? 'low' : 'low';
  if (bestScore < 0.7) return null;
  return {
    spdx: bestEntry.spdx,
    confidence,
    ...(bestEntry.annotation !== undefined ? { annotation: bestEntry.annotation } : {}),
  };
}

// ---------------------------------------------------------------------------
// Manifest + declaration parsing
// ---------------------------------------------------------------------------

const SPDX_LINE_RE = /SPDX-License-Identifier:\s*([A-Za-z0-9.+\- ()]+)/i;
const URL_RE = /https?:\/\/[^\s)>"']+/;

/**
 * Parse an SPDX expression from a manifest field. Returns null when the value
 * is absent/empty. Returns { expression, valid:false } for unrecognized ids
 * so the caller can degrade honestly instead of guessing.
 */
export function parseSpdxExpression(value: string): { expression: string; valid: boolean } | null {
  // SPDX operators are uppercase by spec — case-sensitive matching keeps
  // lowercase "or"/"and" inside ids like "GPL-3.0-or-later" intact.
  const cleaned = value.trim().replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '' || cleaned === 'NOASSERTION') return null;
  if (cleaned === 'UNLICENSED') return { expression: 'UNLICENSED', valid: false };
  const tokens = cleaned
    .split(/\s+(?:AND|OR|WITH)\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return { expression: cleaned, valid: false };
  const valid = tokens.every((t) => KNOWN_SPDX_IDS.has(t.replace(/\+$/, '')));
  return { expression: cleaned, valid };
}

function manifestFindings(dir: string): LicenseFinding[] {
  const findings: LicenseFinding[] = [];

  // package.json
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      const field = typeof pkg.license === 'string' ? pkg.license : null;
      if (field !== null) {
        const parsed = parseSpdxExpression(field);
        const valid = parsed?.valid === true;
        const spdx = parsed?.expression ?? null;
        findings.push({
          path: 'package.json',
          source: 'manifest',
          spdx: valid ? spdx : null,
          confidence: valid ? 'medium' : 'none',
          note: valid
            ? 'manifest declaration — no license file cross-check'
            : `unrecognized SPDX expression in package.json: ${field}`,
        });
      }
    } catch {
      // unreadable package.json — skip silently, other evidence may exist
    }
  }

  // pyproject.toml (PEP 621 [project] table; simple line-level regex — v0.1)
  const pyprojectPath = join(dir, 'pyproject.toml');
  if (existsSync(pyprojectPath) && statSync(pyprojectPath).isFile()) {
    const content = readFileSync(pyprojectPath, 'utf8');
    const plain = /^\s*license\s*=\s*"([^"]+)"/m.exec(content);
    const inline = /^\s*license\s*=\s*\{\s*text\s*=\s*"([^"]+)"/m.exec(content);
    const classifier = /^\s*"(License :: OSI Approved :: [^"]+)"/m.exec(content);
    const raw = plain?.[1] ?? inline?.[1] ?? null;
    if (raw !== null) {
      const parsed = parseSpdxExpression(raw);
      const valid = parsed?.valid === true;
      findings.push({
        path: 'pyproject.toml',
        source: 'manifest',
        spdx: valid ? parsed?.expression ?? null : null,
        confidence: valid ? 'medium' : 'none',
        note: valid ? 'manifest declaration — no license file cross-check' : `unrecognized SPDX expression in pyproject.toml: ${raw}`,
      });
    } else if (classifier?.[1] !== undefined) {
      const spdx = classifierToSpdx(classifier[1]);
      findings.push({
        path: 'pyproject.toml',
        source: 'manifest',
        spdx,
        confidence: spdx === null ? 'none' : 'medium',
        note: spdx === null ? `unmapped trove classifier: ${classifier[1]}` : 'trove classifier — manifest declaration',
      });
    }
  }

  // Cargo.toml ([package] license; simple line-level regex — v0.1)
  const cargoPath = join(dir, 'Cargo.toml');
  if (existsSync(cargoPath) && statSync(cargoPath).isFile()) {
    const content = readFileSync(cargoPath, 'utf8');
    const m = /^\s*license\s*=\s*"([^"]+)"/m.exec(content);
    const raw = m?.[1];
    if (raw !== undefined) {
      const parsed = parseSpdxExpression(raw);
      const valid = parsed?.valid === true;
      findings.push({
        path: 'Cargo.toml',
        source: 'manifest',
        spdx: valid ? parsed?.expression ?? null : null,
        confidence: valid ? 'medium' : 'none',
        note: valid ? 'manifest declaration — no license file cross-check' : `unrecognized SPDX expression in Cargo.toml: ${raw}`,
      });
    }
  }

  return findings;
}

function classifierToSpdx(classifier: string): string | null {
  const c = classifier.toLowerCase();
  const table: Array<[string, string]> = [
    ['license :: osi approved :: mit license', 'MIT'],
    ['license :: osi approved :: apache software license', 'Apache-2.0'],
    ['license :: osi approved :: isc license', 'ISC'],
    ['license :: osi approved :: mozilla public license 2.0', 'MPL-2.0'],
    ['license :: osi approved :: gnu affero general public license v3', 'AGPL-3.0-only'],
    ['license :: osi approved :: gnu lesser general public license v3', 'LGPL-3.0-only'],
    ['license :: osi approved :: gnu general public license v3', 'GPL-3.0-only'],
    ['license :: osi approved :: gnu general public license v2', 'GPL-2.0-only'],
    ['license :: osi approved :: gnu lesser general public license v2', 'LGPL-2.1-only'],
    ['license :: osi approved :: universal public domain', 'Unlicense'],
    ['license :: cc0 1.0 universal', 'CC0-1.0'],
    ['license :: creative commons attribution 4.0', 'CC-BY-4.0'],
  ];
  for (const [needle, spdx] of table) {
    if (c.includes(needle)) return spdx;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Repo scanning
// ---------------------------------------------------------------------------

const ROOT_FILE_RE = /^(licen[cs]e|copying|copyright|notice|unlicen[cs]e)(\..*)?$/i;
const MAX_ROOT_FILES = 8;
const MAX_LICENSES_DIR_FILES = 50;
const POINTER_MAX_CHARS = 800;

function readCandidates(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const matches = entries.filter((e) => ROOT_FILE_RE.test(e));
  const priority = (name: string): number => {
    const lower = name.toLowerCase();
    if (lower.startsWith('license') && !lower.includes('.')) return 0;
    if (lower.startsWith('licen[cs]e')) return 0;
    if (lower.startsWith('licens')) return 1;
    if (lower.startsWith('licenc')) return 1;
    if (lower.startsWith('copying')) return 2;
    if (lower.startsWith('copyright')) return 3;
    if (lower.startsWith('notice')) return 4;
    return 5;
  };
  return matches.sort((a, b) => priority(a) - priority(b)).slice(0, MAX_ROOT_FILES);
}

function detectFile(path: string, content: string): LicenseFinding {
  // REUSE / SPDX declaration line takes precedence (high confidence, direct).
  const spdxLine = SPDX_LINE_RE.exec(content);
  if (spdxLine?.[1] !== undefined) {
    const parsed = parseSpdxExpression(spdxLine[1].trim());
    const valid = parsed?.valid === true;
    return {
      path,
      source: 'license-file',
      spdx: valid ? parsed?.expression ?? null : null,
      confidence: valid ? 'high' : 'none',
      note: valid ? 'SPDX-License-Identifier declaration' : `unrecognized SPDX expression: ${spdxLine[1]}`,
    };
  }

  const match = detectLicenseText(content);
  if (match !== null) {
    return {
      path,
      source: 'license-file',
      spdx: match.spdx,
      confidence: match.confidence,
      ...(match.annotation !== undefined ? { note: match.annotation } : {}),
    };
  }

  const urlMatch = URL_RE.exec(content);
  if (content.length <= 1500 && urlMatch !== null) {
    // "refer to url" style — custom license, keep the pointer.
    // Trailing punctuation is sentence punctuation, not part of the URL.
    const url = urlMatch[0].replace(/[.,;:!?)\]>'"]+$/, '');
    return {
      path,
      source: 'license-file',
      spdx: 'custom',
      confidence: 'none',
      url,
      note: 'custom license text — not SPDX-identifiable',
    };
  }

  return {
    path,
    source: 'license-file',
    spdx: null,
    confidence: 'none',
    note: 'license-shaped file, content not recognized',
  };
}

function scanLicensesDir(dir: string): LicenseFinding[] {
  const dirPath = join(dir, 'LICENSES');
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return [];
  }
  return entries
    .filter((e) => !e.startsWith('.'))
    .sort()
    .slice(0, MAX_LICENSES_DIR_FILES)
    .map((name) => {
      const rel = `LICENSES/${name}`; // forward slashes — annotations are portable text
      const full = join(dirPath, name);
      if (!statSync(full).isFile()) {
        return { path: rel, source: 'licenses-dir' as const, spdx: null, confidence: 'none' as const, note: 'not a regular file' };
      }
      const content = readFileSync(full, 'utf8').slice(0, MAX_FILE_BYTES);
      return detectFile(rel, content);
    });
}

function isPointerFile(content: string): boolean {
  return content.length <= POINTER_MAX_CHARS && /licen[cs]es\//i.test(content);
}

/**
 * Scan a local repo directory for its license situation (criterion F1).
 *
 * Precedence: license files > LICENSES/ components > manifest declarations.
 * Multiple distinct identified ids => multi-license result with a component
 * annotation. BUSL => R1 source-available annotation. Nothing found =>
 * identified: false.
 */
export function scanLicense(dir: string): LicenseResult {
  const files: LicenseFinding[] = [];

  const licensesDirFindings = scanLicensesDir(dir);
  const rootCandidates = readCandidates(dir).map((name) => {
    const content = readFileSync(join(dir, name), 'utf8').slice(0, MAX_FILE_BYTES);
    return { name, content };
  });

  for (const { name, content } of rootCandidates) {
    const finding = detectFile(name, content);
    if (finding.spdx === null && finding.confidence === 'none' && isPointerFile(content)) {
      files.push({
        path: name,
        source: 'pointer-file',
        spdx: null,
        confidence: 'none',
        note: 'pointer file — per-component licenses in LICENSES/',
      });
    } else {
      files.push(finding);
    }
  }
  files.push(...licensesDirFindings);

  const fileFindings = files.filter((f) => f.source !== 'manifest');
  const solidFiles = fileFindings.filter(
    (f) => f.spdx !== null && f.spdx !== 'custom' && (f.confidence === 'high' || f.confidence === 'medium'),
  );
  const customFiles = fileFindings.filter((f) => f.spdx === 'custom');

  let evidence: LicenseFinding[];
  if (solidFiles.length > 0) {
    evidence = solidFiles;
  } else if (customFiles.length > 0) {
    evidence = customFiles;
  } else {
    evidence = manifestFindings(dir).filter((f) => f.spdx !== null);
    files.push(...evidence);
  }

  const byId = new Map<string, LicenseFinding>();
  for (const f of evidence) {
    const id = f.spdx as string;
    if (id === 'custom') continue; // handled by the dedicated custom branch below
    const prev = byId.get(id);
    if (prev === undefined || rankOf(f.confidence) > rankOf(prev.confidence)) byId.set(id, f);
  }
  const components = [...byId.values()];

  const hasCustom = evidence.some((f) => f.spdx === 'custom');
  const identified = components.length > 0 || hasCustom;

  if (!identified) {
    return { identified: false, spdx: null, annotation: null, files };
  }

  if (hasCustom && components.length === 0) {
    const url = evidence.find((f) => f.url !== undefined)?.url;
    return {
      identified: true,
      spdx: 'custom',
      annotation: `custom license — not SPDX-identified${url !== undefined ? ` (see ${url})` : ''}`,
      files,
    };
  }

  const annotationFor = (spdx: string): string | null =>
    LICENSE_FINGERPRINTS.find((f) => f.spdx === spdx)?.annotation ?? null;

  if (components.length >= 2) {
    // Multi-license rule (F1): per-component licenses = PASS with annotation.
    const list = components
      .slice(0, 6)
      .map((c) => `${c.spdx} (${c.path})`)
      .join(', ');
    const more = components.length > 6 ? `, … ${components.length - 6} more` : '';
    let annotation = `multi-license (${components.length} components): ${list}${more}`;
    const busl = components.find((c) => c.spdx === 'BUSL-1.1' || annotationFor(c.spdx ?? '') !== null);
    const extra = busl !== undefined && busl.spdx !== null ? annotationFor(busl.spdx) : null;
    if (extra !== null) annotation += `; ${busl?.spdx} is ${extra}`;
    return { identified: true, spdx: components.map((c) => c.spdx).join(' AND '), annotation, files };
  }

  const only = components[0];
  const spdx = only?.spdx ?? null;
  return {
    identified: true,
    spdx,
    annotation: spdx !== null ? annotationFor(spdx) ?? null : null,
    files,
  };
}

function rankOf(c: Confidence): number {
  switch (c) {
    case 'high':
      return 3;
    case 'medium':
      return 2;
    case 'low':
      return 1;
    default:
      return 0;
  }
}
