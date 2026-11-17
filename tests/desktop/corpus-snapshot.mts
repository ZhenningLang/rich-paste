// Regression guard for converter changes (0.3.2): converts every HTML sample in the repo the way the plugin
// does (whole-page cleaning on and off; decision, images, Markdown) and compares with a snapshot taken before.
//   node tests/desktop/corpus-snapshot.mts save    <file.json>   # on the code before your change
//   node tests/desktop/corpus-snapshot.mts compare <file.json>   # after it: lists every sample whose output moved
// Not a *.test.ts file: `node --test tests/desktop/` does not run it.
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { JSDOM } from 'jsdom'

import { convertHtml, pasteDecision, pasteShape } from '../../desktop/src/convert.ts'
import { setLocale } from '../../desktop/src/i18n.ts'
import { conversionSource, prepareHtml } from '../../desktop/src/maincontent.ts'

const [mode, file] = process.argv.slice(2)
if (!['save', 'compare'].includes(mode) || !file) {
  console.error('usage: node tests/desktop/corpus-snapshot.mts save|compare <file.json>')
  process.exit(2)
}
setLocale('zh')
;(globalThis as any).DOMParser ??= class { parseFromString(html: string) { return new JSDOM(html).window.document } }
const parse = (html: string) => new JSDOM(html).window.document
const DIRS = ['tests/convert', 'docs/bench-main-content/samples', 'docs/regression/samples', 'tests/desktop/fixtures']
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
process.chdir(root)
const files = execFileSync('find', [...DIRS.filter(d => { try { execFileSync('test', ['-d', d]); return true } catch { return false } }), '-name', '*.html'], { encoding: 'utf8' })
  .trim().split('\n').filter(Boolean).sort()

const now: Record<string, unknown> = {}
for (const f of files) {
  const html = readFileSync(f, 'utf8')
  const row: Record<string, unknown> = {}
  for (const mainContent of [true, false]) {
    const p = prepareHtml(html, { mainContent, parse })
    if (p.kind === 'tooBig') { row[mainContent ? 'clean' : 'asPasted'] = 'tooBig'; continue }
    const shape = pasteShape(p.doc, html)
    const c = convertHtml(conversionSource(p))
    row[mainContent ? 'clean' : 'asPasted'] = { kind: p.kind, summary: shape.summary, decision: pasteDecision(shape, 'smart'), images: c.images, markdown: c.markdown }
  }
  now[f] = row
}

if (mode === 'save') {
  writeFileSync(file, JSON.stringify(now, null, 1))
  console.log(`saved ${files.length} samples to ${file}`)
} else {
  const before = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const changed = files.filter(f => f in before && JSON.stringify(before[f]) !== JSON.stringify(now[f]))
  const added = files.filter(f => !(f in before))
  console.log(`samples ${files.length}, compared ${files.length - added.length}, changed ${changed.length}, new ${added.length}`)
  for (const f of changed) console.log(`CHANGED ${f}`)
  for (const f of added) console.log(`new (no snapshot) ${f}`)
  process.exit(changed.length ? 1 : 0)
}
