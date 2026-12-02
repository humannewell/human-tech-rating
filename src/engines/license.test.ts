import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LICENSE_FINGERPRINTS } from './license-fingerprints.js';
import { detectLicenseText, normalizeLicenseText, parseSpdxExpression, scanLicense } from './license.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function entry(spdx: string): string {
  const fp = LICENSE_FINGERPRINTS.find((f) => f.spdx === spdx);
  if (fp === undefined) throw new Error(`no fingerprint for ${spdx}`);
  return fp.text;
}

function tmpRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'htr-license-'));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

// Fully-typed MIT fixture (real-world shape: concrete copyright line, no
// "MIT License" heading variant tested separately below).
const MIT_FIXTURE = `MIT License

Copyright (c) 2026 Jordan Newell

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`;

// Fully-typed BSD-3 fixture (discriminates from BSD-2 via clause 3).
const BSD3_FIXTURE = `Copyright (c) 2026 Example Corp. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`;

// Fully-typed BSD-2 fixture (must NOT match BSD-3).
const BSD2_FIXTURE = `Copyright (c) 2026 Example Corp. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`;

// ---------------------------------------------------------------------------
// normalizeLicenseText
// ---------------------------------------------------------------------------

describe('normalizeLicenseText', () => {
  it('lowercases, strips punctuation, and folds 4-digit years', () => {
    const out = normalizeLicenseText('Copyright (c) 2026,  ACME!\n\nAll rights reserved... v2.0');
    expect(out).toBe('copyright c year acme all rights reserved v2 0');
  });

  it('keeps non-year digits so version words survive', () => {
    expect(normalizeLicenseText('Version 3, 29 June 2007')).toContain('version');
  });
});

// ---------------------------------------------------------------------------
// detectLicenseText — single-license text matching
// ---------------------------------------------------------------------------

describe('detectLicenseText', () => {
  it('matches MIT exactly (high confidence)', () => {
    const m = detectLicenseText(MIT_FIXTURE);
    expect(m?.spdx).toBe('MIT');
    expect(m?.confidence).toBe('high');
  });

  it('matches MIT without the "MIT License" heading (real-world variant)', () => {
    const fixture = MIT_FIXTURE.replace(/^MIT License\n\n/, '');
    const m = detectLicenseText(fixture);
    expect(m?.spdx).toBe('MIT');
    expect(['high', 'medium']).toContain(m?.confidence);
  });

  it('matches BSD-3-Clause and does NOT degrade to BSD-2-Clause', () => {
    const m = detectLicenseText(BSD3_FIXTURE);
    expect(m?.spdx).toBe('BSD-3-Clause');
    expect(m?.spdx).not.toBe('BSD-2-Clause');
  });

  it('matches BSD-2-Clause without pulling in BSD-3-Clause', () => {
    const m = detectLicenseText(BSD2_FIXTURE);
    expect(m?.spdx).toBe('BSD-2-Clause');
  });

  it('matches ISC', () => {
    const m = detectLicenseText(entry('ISC'));
    expect(m?.spdx).toBe('ISC');
    expect(m?.confidence).toBe('high');
  });

  it('matches MPL-2.0', () => {
    const m = detectLicenseText(entry('MPL-2.0'));
    expect(m?.spdx).toBe('MPL-2.0');
  });

  it('matches Zlib', () => {
    const m = detectLicenseText(entry('Zlib'));
    expect(m?.spdx).toBe('Zlib');
  });

  it('matches Unlicense', () => {
    const m = detectLicenseText(entry('Unlicense'));
    expect(m?.spdx).toBe('Unlicense');
  });

  it('detects Apache-2.0 through an APPENDIX preamble (full-file shape)', () => {
    const appendix = `APPENDIX: How to apply the Apache License to your work.

Copyright 2026 Example Corp

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

`;
    const m = detectLicenseText(appendix + entry('Apache-2.0'));
    expect(m?.spdx).toBe('Apache-2.0');
    expect(m?.confidence).toBe('high');
  });

  it('detects a GPL-3.0 excerpt at lower confidence', () => {
    const gpl3 = entry('GPL-3.0-only');
    const fixture = 'Legal Notice\n\nSome Project\n\n' + gpl3.slice(0, 900);
    const m = detectLicenseText(fixture);
    expect(m?.spdx).toBe('GPL-3.0-only');
    expect(['medium', 'low']).toContain(m?.confidence);
  });

  it('detects a BSL-1.1 excerpt (source-available, annotation carried)', () => {
    const bsl = entry('BSL-1.1');
    const fixture = 'Business Source License\n\n' + bsl.slice(0, 600);
    const m = detectLicenseText(fixture);
    expect(m?.spdx).toBe('BSL-1.1');
    expect(m?.annotation).toBe('source-available (not OSI-approved)');
  });

  it('detects AGPL-3.0 and keeps it distinct from GPL-3.0', () => {
    const agpl = entry('AGPL-3.0-only');
    const m = detectLicenseText(agpl.slice(0, 1000));
    expect(m?.spdx).toBe('AGPL-3.0-only');
    expect(detectLicenseText(entry('GPL-3.0-only').slice(0, 1000))?.spdx).toBe('GPL-3.0-only');
    expect(detectLicenseText(entry('LGPL-3.0-only').slice(0, 1000))?.spdx).toBe('LGPL-3.0-only');
    expect(detectLicenseText(entry('LGPL-2.1-only').slice(0, 1000))?.spdx).toBe('LGPL-2.1-only');
  });

  it('detects CC0 and CC-BY-4.0 content licenses distinctly', () => {
    expect(detectLicenseText(entry('CC0-1.0').slice(0, 1000))?.spdx).toBe('CC0-1.0');
    expect(detectLicenseText(entry('CC-BY-4.0').slice(0, 1000))?.spdx).toBe('CC-BY-4.0');
  });

  it('detects EPL-2.0', () => {
    const m = detectLicenseText(entry('EPL-2.0').slice(0, 1000));
    expect(m?.spdx).toBe('EPL-2.0');
  });

  it('returns null for non-license prose', () => {
    expect(detectLicenseText('This project is proprietary. All rights reserved. Do not redistribute.')).toBeNull();
    expect(detectLicenseText('')).toBeNull();
    expect(detectLicenseText('short')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// parseSpdxExpression — manifest expressions
// ---------------------------------------------------------------------------

describe('parseSpdxExpression', () => {
  it('accepts single ids and AND/OR expressions', () => {
    expect(parseSpdxExpression('MIT')).toEqual({ expression: 'MIT', valid: true });
    expect(parseSpdxExpression('MIT OR Apache-2.0')).toEqual({ expression: 'MIT OR Apache-2.0', valid: true });
    expect(parseSpdxExpression('(MIT OR GPL-3.0-or-later) AND CC-BY-4.0')).toEqual({
      expression: 'MIT OR GPL-3.0-or-later AND CC-BY-4.0',
      valid: true,
    });
    expect(parseSpdxExpression('GPL-2.0+')).toEqual({ expression: 'GPL-2.0+', valid: false }); // '+' tolerated token-wise; base id not in table
  });

  it('marks UNLICENSED and unknown ids invalid', () => {
    expect(parseSpdxExpression('UNLICENSED')).toEqual({ expression: 'UNLICENSED', valid: false });
    expect(parseSpdxExpression('Acme-Proprietary-9')?.valid).toBe(false);
    expect(parseSpdxExpression('NOASSERTION')).toBeNull();
    expect(parseSpdxExpression('  ')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// scanLicense — repo-level behavior (tmp dirs)
// ---------------------------------------------------------------------------

describe('scanLicense', () => {
  it('returns identified:false for an empty repo', () => {
    const dir = tmpRepo({ 'src/index.ts': 'export const x = 1;\n' });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(false);
      expect(r.spdx).toBeNull();
      expect(r.annotation).toBeNull();
      expect(r.files).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('identifies MIT from LICENSE', () => {
    const dir = tmpRepo({ LICENSE: MIT_FIXTURE });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('MIT');
      expect(r.annotation).toBeNull();
      expect(r.files[0]?.path).toBe('LICENSE');
      expect(r.files[0]?.confidence).toBe('high');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('annotates BUSL-1.1 as source-available (R1)', () => {
    const dir = tmpRepo({ LICENSE: entry('BSL-1.1') });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('BSL-1.1');
      expect(r.annotation).toBe('source-available (not OSI-approved)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles a LICENSES/ dir as per-component multi-license (REUSE)', () => {
    const dir = tmpRepo({
      'LICENSES/MIT.txt': entry('MIT'),
      'LICENSES/Apache-2.0.txt': entry('Apache-2.0'),
      'LICENSES/CC-BY-4.0.txt': entry('CC-BY-4.0'),
    });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('Apache-2.0 AND CC-BY-4.0 AND MIT');
      expect(r.annotation).toContain('multi-license (3 components)');
      expect(r.annotation).toContain('MIT (LICENSES/MIT.txt)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles a pointer LICENSE file referencing LICENSES/ (REUSE SPDX style)', () => {
    const dir = tmpRepo({
      LICENSE: 'All code in this repository is licensed per-component.\nSee LICENSES/MIT.txt and LICENSES/CC-BY-4.0.txt for terms.\n',
      'LICENSES/MIT.txt': entry('MIT'),
      'LICENSES/CC-BY-4.0.txt': entry('CC-BY-4.0'),
    });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      const pointer = r.files.find((f) => f.path === 'LICENSE');
      expect(pointer?.source).toBe('pointer-file');
      expect(r.annotation).toContain('multi-license (2 components)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles hybrid code+content repos (LICENSE + LICENSE.md)', () => {
    const dir = tmpRepo({ LICENSE: MIT_FIXTURE, 'LICENSE.md': entry('CC-BY-4.0') });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('MIT AND CC-BY-4.0');
      expect(r.annotation).toContain('MIT (LICENSE)');
      expect(r.annotation).toContain('CC-BY-4.0 (LICENSE.md)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns custom + URL for a "refer to url" license', () => {
    const dir = tmpRepo({
      LICENSE:
        'Copyright 2026 Acme Corp. This software is made available under the Acme Community License.\nFull terms: https://example.com/acme-license. By using this software you agree to those terms.\n',
    });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('custom');
      expect(r.annotation).toBe('custom license — not SPDX-identified (see https://example.com/acme-license)');
      expect(r.files[0]?.url).toBe('https://example.com/acme-license');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses package.json license field when no license file exists', () => {
    const dir = tmpRepo({ 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', license: 'MIT' }) });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('MIT');
      const f = r.files[0];
      expect(f?.source).toBe('manifest');
      expect(f?.confidence).toBe('medium');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not identify UNLICENSED package.json', () => {
    const dir = tmpRepo({ 'package.json': JSON.stringify({ license: 'UNLICENSED' }) });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads pyproject.toml PEP 621 license string', () => {
    const dir = tmpRepo({ 'pyproject.toml': '[project]\nname = "x"\nlicense = "Apache-2.0"\n' });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('Apache-2.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads Cargo.toml license field', () => {
    const dir = tmpRepo({ 'Cargo.toml': '[package]\nname = "x"\nlicense = "MPL-2.0"\n' });
    try {
      const r = scanLicense(dir);
      expect(r.identified).toBe(true);
      expect(r.spdx).toBe('MPL-2.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers file evidence over manifest evidence', () => {
    const dir = tmpRepo({
      LICENSE: MIT_FIXTURE,
      'package.json': JSON.stringify({ license: 'Apache-2.0' }),
    });
    try {
      const r = scanLicense(dir);
      expect(r.spdx).toBe('MIT');
      expect(r.files.every((f) => f.source !== 'manifest')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles a nonexistent directory gracefully', () => {
    const r = scanLicense(join(tmpdir(), 'htr-does-not-exist-xyz'));
    expect(r.identified).toBe(false);
    expect(r.files).toEqual([]);
  });

  it('does not leave fixture dirs behind', () => {
    // sanity for the tmpRepo helper itself
    const dir = tmpRepo({ LICENSE: MIT_FIXTURE });
    expect(existsSync(dir)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });
});
