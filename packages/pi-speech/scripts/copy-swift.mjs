import { copyFileSync } from 'node:fs'
import { URL } from 'node:url'

copyFileSync(new URL('../src/apple-stt.swift', import.meta.url), new URL('../dist/apple-stt.swift', import.meta.url))
