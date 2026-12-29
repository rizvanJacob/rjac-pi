import { basename } from 'node:path'

import type { Vocabulary } from './vocab.js'

const SYMBOLS: Record<string, string> = { '.': 'dot', '/': 'slash', _: 'underscore', '-': 'dash' }

/** Lowercase words a person says for a name: `getUserById` → ["get","user","by","id"], `auth.ts` → ["auth","dot","ts"]. */
export function spokenWords(name: string, withSymbols = true): string[] {
  const out: string[] = []
  for (const part of name.split(/([./_-])/)) {
    if (!part) continue
    if (SYMBOLS[part]) {
      if (withSymbols && part === '.') out.push(SYMBOLS[part])
      continue
    }
    for (const w of part.split(
      /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/,
    ))
      if (w) out.push(w.toLowerCase())
  }
  return out
}

/** How a name reads aloud: `getUserById` → "get user by id", `src/auth.ts` → "auth dot ts". */
export function sayName(name: string): string {
  const base = name.includes('/') ? basename(name) : name
  return spokenWords(base).join(' ')
}

/** Edit distance, or `max + 1` as soon as it must exceed `max`. */
function lev(a: string, b: string, max = Infinity): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > max) return max + 1
  const prev = new Int32Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!
    prev[0] = i
    let rowMin = prev[0]
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!
      const v = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (ca === b.charCodeAt(j - 1) ? 0 : 1))
      prev[j] = v
      if (v < rowMin) rowMin = v
      diag = tmp
    }
    if (rowMin > max) return max + 1
  }
  return prev[b.length]!
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3))
  return out
}

export interface NameMatch {
  name: string
  path?: string
  heard: string
  score: number
}

interface Candidate {
  name: string
  path?: string
  alias: string
}

/** Only authorized repository entries; no session history or learned dictionary. */
export function matchNames(transcript: string, vocabulary: Vocabulary, limit = 30, minScore = 0.66): NameMatch[] {
  const words = transcript
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!words.length || words.length > 6000) return []
  const candidates: Candidate[] = []
  for (const symbol of vocabulary.symbols.slice(0, 2000))
    candidates.push({ name: symbol.name, path: symbol.path, alias: symbol.name })
  for (const file of vocabulary.files.slice(0, 2000)) {
    const leaf = basename(file.path)
    candidates.push({ name: file.path, alias: leaf })
    const stem = leaf.replace(/\.[^.]+$/, '')
    if (stem.length >= 4 && stem !== leaf) candidates.push({ name: file.path, alias: stem })
  }
  const forms: { form: string; candidate: Candidate; tris: number }[] = []
  const index = new Map<string, number[]>()
  for (const candidate of candidates) {
    for (const form of new Set([spokenWords(candidate.alias).join(''), spokenWords(candidate.alias, false).join('')])) {
      if (form.length < 4) continue
      const tris = trigrams(form)
      const id = forms.push({ form, candidate, tris: tris.size }) - 1
      for (const t of tris) {
        const list = index.get(t)
        if (list) list.push(id)
        else index.set(t, [id])
      }
    }
  }
  const best = new Map<string, NameMatch>()
  const seen = new Set<string>()
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 6 && i + n <= words.length; n++) {
      const heard = words.slice(i, i + n).join(' ')
      const letters = heard.replace(/ /g, '')
      if (letters.length < 4 || letters.length > 128 || seen.has(letters)) continue
      seen.add(letters)
      const wt = trigrams(letters)
      const counts = new Map<number, number>()
      for (const tri of wt) for (const id of index.get(tri) ?? []) counts.set(id, (counts.get(id) ?? 0) + 1)
      for (const [id, shared] of counts) {
        const f = forms[id]
        if (!f || shared < Math.max(1, Math.min(f.tris, wt.size) * 0.3)) continue
        const longest = Math.max(f.form.length, letters.length)
        if (Math.abs(letters.length - f.form.length) > longest * (1 - minScore)) continue
        const score = 1 - lev(letters, f.form, Math.floor(longest * (1 - minScore))) / longest
        if (score < minScore) continue
        const { name, path } = f.candidate
        const key = `${name}\0${path ?? ''}`
        const previous = best.get(key)
        if (!previous || score > previous.score) best.set(key, { name, ...(path ? { path } : {}), heard, score })
      }
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || b.heard.length - a.heard.length)
    .slice(0, Math.min(limit, 30))
}

export function recognizerHints(vocabulary: Vocabulary): string[] {
  const out = new Set<string>()
  const add = (name: string) => {
    if (name.length >= 3 && name.length <= 60 && out.size < 100) out.add(name)
  }
  vocabulary.localHints.forEach(add)
  vocabulary.symbols.slice(0, 30).forEach(({ name }) => add(name))
  vocabulary.files.slice(0, 2000).forEach(({ path }) => add(basename(path)))
  return [...out]
}
