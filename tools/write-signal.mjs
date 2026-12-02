#!/usr/bin/env node
// 信号件唯一写入口（CARD-DEDUPE-01 P1）。不进包：package.json 的 files/exports 均不含 tools/。
// 用法：node tools/write-signal.mjs --channel doubao --name CARD-X.done --title "标题" [--evidence "依据"] [--body 正文.md]
// 退出码：0 WROTE / 2 REFUSED-EXISTS / 3 REFUSED-DELIVERED / 1 USAGE
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const arg = (k, d = '') => { const i = argv.indexOf(`--${k}`); return i >= 0 ? (argv[i + 1] ?? d) : d }
const channel = arg('channel'); const name = arg('name')
if (!channel || !name) {
  console.log('USAGE node tools/write-signal.mjs --channel <c> --name <file.done> --title <t> [--evidence <e>] [--body <file>] [--signals-root <d>] [--delivered-root <d>]')
  process.exit(1)
}
const signalsRoot = arg('signals-root', 'C:\\dsh-relay\\signals')
const deliveredRoot = arg('delivered-root', join(homedir(), '.dsh', 'profiles', 'desktop', 'dsh-handoff-relay', 'delivered'))
const dir = join(signalsRoot, channel); const target = join(dir, name); const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}`)
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const pad = (n) => String(n).padStart(2, '0')
const now = new Date(); const offMin = -now.getTimezoneOffset()
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offMin < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offMin) / 60))}:${pad(Math.abs(offMin) % 60)}`
const bodyFile = arg('body')
const body = bodyFile
  ? readFileSync(bodyFile, 'utf8')
  : `${arg('title', name)}\n\n- 写入入口：write-signal.mjs\n- 写入时间：${stamp}\n${arg('evidence') ? `- 依据：${arg('evidence')}\n` : ''}\n<!-- DONE -->\n`
const digest = sha(Buffer.from(body, 'utf8'))

console.log(`ROOTS signals=${dir} delivered=${deliveredRoot}`)
mkdirSync(dir, { recursive: true })
// 只清龄期 >60s 的自己前缀残留：无条件清理会删掉并发进程正在写的临时件，导致其 rename 失败。
for (const f of readdirSync(dir)) {
  if (!f.startsWith('.tmp-')) continue
  try { if (Date.now() - statSync(join(dir, f)).mtimeMs > 60_000) unlinkSync(join(dir, f)) } catch {}
}

// ① 源目录同名件存在 ⇒ 拒
if (existsSync(target)) {
  console.log(`REFUSED-EXISTS ${target} ${sha(readFileSync(target))}`)
  process.exit(2)
}
// ② 任一已投副本同名且同 sha ⇒ 拒
for (const sub of (existsSync(deliveredRoot) ? readdirSync(deliveredRoot) : [])) {
  const p = join(deliveredRoot, sub, name)
  try { if (statSync(p).isFile() && sha(readFileSync(p)) === digest) { console.log(`REFUSED-DELIVERED ${p} ${digest}`); process.exit(3) } } catch {}
}
// ③ 临时名 + rename 原子落盘
writeFileSync(tmp, body, 'utf8')
renameSync(tmp, target)
console.log(`WROTE ${target} ${digest}`)
process.exit(0)
