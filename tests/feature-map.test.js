// FEATURE-MAP drift gate (Lauren Tan principle 2 + 7): the feature map
// is only useful for reproducing reports if it tracks the shipped code.
// These checks make the map fail CI-style when it goes stale:
//   1. every element id the map cites must exist in the deployed code
//      (defined as id="..." or referenced as '#id' / _DOM.get('id'));
//   2. every src/app module must be named in the map;
//   3. every settings key and settings action the settings panel emits
//      must be named in the map.
// Verified against a known-bad input before being trusted: run against
// the pre-2026-12-10 map, checks 2 and 3 fail (mesh-relay.js, outbox.js,
// scheduled-send.js and the mesh-relay settings keys were missing).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';

const map = readFileSync(new URL('../FEATURE-MAP.md', import.meta.url), 'utf8');
const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const appFiles = readdirSync(new URL('../src/app/', import.meta.url)).filter(f => f.endsWith('.js'));
const appSrc = appFiles.map(f => readFileSync(new URL('../src/app/' + f, import.meta.url), 'utf8')).join('\n');
const allCode = index + '\n' + appSrc;
const settingsPanel = readFileSync(new URL('../src/app/settings-panel.js', import.meta.url), 'utf8');

function collect(re, text) {
  const out = new Set();
  for (const m of text.matchAll(re)) out.add(m[1]);
  return out;
}

describe('FEATURE-MAP drift gate', () => {
  it('every #id cited in the map exists in the deployed code', () => {
    const cited = collect(/`#([A-Za-z][A-Za-z0-9_-]*)`/g, map);
    const defined = collect(/id="([A-Za-z][A-Za-z0-9_-]*)"/g, allCode);
    const referenced = new Set([
      ...collect(/['"`]#([A-Za-z][A-Za-z0-9_-]*)['"`]/g, allCode),
      ...collect(/_DOM\.get\('([A-Za-z][A-Za-z0-9_-]*)'\)/g, allCode),
      ...collect(/getElementById\('([A-Za-z][A-Za-z0-9_-]*)'\)/g, allCode),
    ]);
    const missing = [...cited].filter(id => !defined.has(id) && !referenced.has(id));
    expect(missing, `map cites ids that do not exist: ${missing.join(', ')}`).toEqual([]);
    expect(cited.size).toBeGreaterThan(50); // guard against a vacuous pass
  });

  it('every src/app module is named in the map', () => {
    // Named either as a bare filename (the section-5 table form) or with
    // its path (`src/app/<file>`, the form used in feature sections).
    const missing = appFiles.filter(f => !map.includes('`' + f + '`') && !map.includes('src/app/' + f));
    expect(missing, `modules missing from FEATURE-MAP: ${missing.join(', ')}`).toEqual([]);
  });

  it('every settings key the panel emits is named in the map', () => {
    const keys = new Set([
      ...collect(/(?:check|selectRow)\('([a-z0-9-]+)'/g, settingsPanel),
    ]);
    // The map names keys either bare (`key`) or in its settings-table
    // form (`data-setting="key"`); both unambiguously name the key.
    const missing = [...keys].filter(k => !map.includes('`' + k + '`') && !map.includes('data-setting="' + k + '"'));
    expect(missing, `settings keys missing from FEATURE-MAP: ${missing.join(', ')}`).toEqual([]);
    expect(keys.size).toBeGreaterThan(20);
  });

  it('every settings action the panel emits is named in the map', () => {
    const actions = new Set([
      ...collect(/action\('([a-z0-9-]+)'/g, settingsPanel),
      ...collect(/data-action="([a-z0-9-]+)"/g, settingsPanel),
    ]);
    const missing = [...actions].filter(a => !map.includes(a));
    expect(missing, `settings actions missing from FEATURE-MAP: ${missing.join(', ')}`).toEqual([]);
    expect(actions.size).toBeGreaterThan(10);
  });
});
