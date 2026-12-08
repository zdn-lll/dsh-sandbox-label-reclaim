/**
 * Windows integrity-label inspection and repair for DSH workspace folders.
 *
 * DSH's Windows sandbox (`@deepseek-ai/dsh-sandbox-windows-acl`) stamps every
 * workspace folder with an inheritable `Low` mandatory label and deliberately
 * never revokes that edit: the security descriptor is its cross-session reuse
 * cache. The label leaks out of DSH though — an executable inside such a folder
 * is started at Low integrity, and Low processes cannot write to a Medium
 * `%TEMP%`, so installers die with "error 5: access denied".
 *
 * This module owns the *inspection* and the *repair* of that one label. Every
 * step shells out to the OS `icacls.exe`: the host process is not sandboxed, so
 * it runs at Medium integrity and may raise a label, while every tool child DSH
 * spawns is Low and may not.
 *
 * @module dsh-sandbox-label-reclaim/reclaim
 */

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

const SYSTEM_ROOT = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const ICACLS = join(SYSTEM_ROOT, 'System32', 'icacls.exe')

/** `icacls` prints mandatory labels as this English fixed string on every locale. */
const LOW_LABEL = /Low Mandatory Level/i
/** A DSH sandbox capability SID: `S-1-4-<random>.<random>` (temp grants add one more part). */
const CAPABILITY_SID = /\bS-1-4-\d+-\d+(?:-\d+)?\b/g
/** The ambient-delete deny DSH adds next to every capability ACE. */
const AMBIENT_DENY = /Everyone:\(CI\)\(DENY\)\(DC\)/i

/** Directories a repair must never touch, even if a session once used them. */
const PROTECTED_PREFIXES = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\$recycle.bin',
  'c:\\system volume information',
]

/**
 * Why a path is not a safe repair target, if it is not.
 *
 * @param {string} dir - candidate directory.
 * @returns {{ok: true, absolute: string} | {ok: false, reason: string}}
 */
export function checkRepairable(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return { ok: false, reason: 'empty path' }
  const absolute = resolve(dir)
  if (!existsSync(absolute)) return { ok: false, reason: 'does not exist' }
  let stats
  try {
    stats = statSync(absolute)
  } catch (error) {
    return { ok: false, reason: 'unreadable: ' + messageOf(error) }
  }
  if (!stats.isDirectory()) return { ok: false, reason: 'not a directory' }
  const { root } = parse(absolute)
  if (absolute.toLowerCase() === root.toLowerCase()) return { ok: false, reason: 'drive root' }
  const relative = absolute.slice(root.length)
  if (!relative.includes(sep)) return { ok: false, reason: 'top-level directory' }
  const lower = absolute.toLowerCase()
  for (const prefix of PROTECTED_PREFIXES) {
    if (lower === prefix || lower.startsWith(prefix + sep)) return { ok: false, reason: 'system directory' }
  }
  return { ok: true, absolute }
}

/**
 * Read the security descriptor facts this plugin cares about from one directory.
 *
 * @param {string} dir - directory to inspect.
 * @param {{signal?: AbortSignal}} [options] - cancellation.
 * @returns {Promise<{path: string, low: boolean, sandboxAces: string[], ambientDeleteDeny: boolean, marked: boolean, error?: string}>}
 */
export async function inspectDirectory(dir, options = {}) {
  const outcome = await runIcacls([dir], options)
  const text = outcome.text
  const sandboxAces = [...new Set(text.match(CAPABILITY_SID) ?? [])]
  const low = LOW_LABEL.test(text)
  return {
    path: dir,
    low,
    sandboxAces,
    ambientDeleteDeny: AMBIENT_DENY.test(text),
    marked: low || sandboxAces.length > 0,
    ...outcome.error === undefined ? {} : { error: outcome.error },
  }
}

/**
 * Restore Medium integrity on one directory (and optionally drop the sandbox
 * ACEs the sandbox left behind), then verify the result.
 *
 * The label write needs WRITE_OWNER on the object; the workspace owner holds
 * Full control, so the Medium-integrity host can always perform it while a Low
 * tool child cannot (Windows refuses to assign a higher label from a lower
 * integrity context: "Indicates a particular Security ID may not be assigned as
 * the label of an object").
 *
 * @param {string} dir - directory to repair.
 * @param {{
 *   deep?: boolean,      // propagate the label through the tree (/T); default true
 *   cleanup?: boolean,   // also remove sandbox ACEs and the ambient-delete deny
 *   report?: object,     // a previous inspectDirectory() result to skip the re-read
 *   signal?: AbortSignal,
 * }} [options] - repair shape.
 * @returns {Promise<object>} the before/after report and whether anything changed.
 */
export async function repairDirectory(dir, options = {}) {
  const deep = options.deep !== false
  const cleanup = options.cleanup === true
  const before = options.report ?? await inspectDirectory(dir, options)
  const needsLabel = before.low === true
  const needsCleanup = cleanup && (before.sandboxAces.length > 0 || before.ambientDeleteDeny === true)
  if (!needsLabel && !needsCleanup) {
    // The DSH ACEs are supposed to stay (they are the sandbox's reuse cache);
    // only the label is this plugin's business. Re-running the tree write just
    // because an ACE remains would cost minutes on every sweep.
    return { path: dir, changed: false, verified: true, before, after: before, steps: [] }
  }

  const steps = []
  if (needsLabel) {
    const labelArgs = [dir, '/setintegritylevel', '(OI)(CI)M']
    if (deep) labelArgs.push('/T')
    labelArgs.push('/C')
    steps.push(await runIcacls(labelArgs, options))
  }

  if (needsCleanup) {
    for (const sid of before.sandboxAces) {
      const args = [dir, '/remove:g', `*${sid}`]
      if (deep) args.push('/T')
      args.push('/C')
      steps.push(await runIcacls(args, options))
    }
    if (before.ambientDeleteDeny) {
      const args = [dir, '/remove:d', '*S-1-1-0']
      if (deep) args.push('/T')
      args.push('/C')
      steps.push(await runIcacls(args, options))
    }
  }

  let after = await inspectDirectory(dir, options)
  let children = sampleEntries(dir, 5)
  let remainingLow = await lowChildren(children, options)
  if (needsLabel && remainingLow.length > 0) {
    // Root-only propagation covers inherited labels (the normal case). A child
    // that still reads Low carries an EXPLICIT label — a file copied or moved
    // in from another Low tree. `icacls` silently ignores the inheritable flags
    // on such a file during a /T walk, so escalate: one full-tree pass, then a
    // direct per-file set (no inheritance flags) for the sampled survivors.
    if (deep !== true) {
      steps.push(await runIcacls([dir, '/setintegritylevel', '(OI)(CI)M', '/T', '/C'], options))
    }
    for (const child of remainingLow) {
      steps.push(await runIcacls([child, '/setintegritylevel', 'M', '/C'], options))
    }
    after = await inspectDirectory(dir, options)
    children = sampleEntries(dir, 5)
    remainingLow = await lowChildren(children, options)
  }
  const failures = steps.filter((step) => step.error !== undefined).map((step) => step.error)
  return {
    path: dir,
    changed: before.low !== after.low
      || before.sandboxAces.length !== after.sandboxAces.length
      || before.ambientDeleteDeny !== after.ambientDeleteDeny,
    verified: !after.low && remainingLow.length === 0,
    before,
    after,
    sampledChildren: children.length,
    remainingLow,
    steps,
    ...failures.length === 0 ? {} : { error: failures.join(' | ') },
  }
}

/**
 * Apply DSH's Low integrity label to one workspace folder.
 *
 * The sandbox's own grant adds the label as one third of a standing security
 * descriptor edit. This is the label alone: it is what makes executables inside
 * the folder start at Low integrity, and it is compatible with the sandbox's
 * later grant (the exact-ACE check simply sees the label already standing).
 *
 * @param {string} dir - workspace root.
 * @param {{
 *   deep?: boolean,      // explicit /T walk instead of relying on inheritance
 *   report?: object,     // a previous inspectDirectory() result
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [options] - apply shape.
 * @returns {Promise<object>} before/after report and whether the label is applied.
 */
export async function applyLowLabel(dir, options = {}) {
  const deep = options.deep === true
  const before = options.report ?? await inspectDirectory(dir, options)
  if (before.low === true) {
    return { path: dir, changed: false, verified: true, before, after: before, steps: [], remainingExplicit: [] }
  }

  const steps = []
  const args = [dir, '/setintegritylevel', '(OI)(CI)L']
  if (deep) args.push('/T')
  args.push('/C')
  steps.push(await runIcacls(args, options))

  let after = await inspectDirectory(dir, options)
  let children = sampleEntries(dir, 5)
  let remainingExplicit = await childrenNotLow(children, options)
  if (after.low !== true || remainingExplicit.length > 0) {
    // A child with an explicit Medium label ignores the inheritable flags, and
    // a failed root write leaves the root itself untouched: set both directly.
    const direct = [dir, ...remainingExplicit.filter((child) => child !== dir)]
    for (const path of direct) {
      steps.push(await runIcacls([path, '/setintegritylevel', 'L', '/C'], options))
    }
    after = await inspectDirectory(dir, options)
    children = sampleEntries(dir, 5)
    remainingExplicit = await childrenNotLow(children, options)
  }
  const failures = steps.filter((step) => step.error !== undefined).map((step) => step.error)
  return {
    path: dir,
    changed: before.low !== after.low,
    verified: after.low === true && remainingExplicit.length === 0,
    before,
    after,
    sampledChildren: children.length,
    remainingExplicit,
    steps,
    ...failures.length === 0 ? {} : { error: failures.join(' | ') },
  }
}

/**
 * Inspect a bounded list of child files and return the ones that are NOT Low.
 *
 * @param {string[]} paths - child files to check.
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options] - cancellation and budget.
 * @returns {Promise<string[]>} the subset without the Low label.
 */
async function childrenNotLow(paths, options = {}) {
  const out = []
  for (const path of paths) {
    const report = await inspectDirectory(path, options)
    if (report.low !== true) out.push(path)
  }
  return out
}

/**
 * Sample up to `limit` files under `dir` (breadth-first, bounded queue) so a
 * repair can prove the tree followed the root label without walking everything.
 *
 * @param {string} dir - root to sample.
 * @param {number} limit - maximum files to return.
 * @returns {string[]} absolute file paths.
 */
export function sampleEntries(dir, limit = 5) {
  const found = []
  const queue = [dir]
  while (queue.length > 0 && found.length < limit) {
    const current = queue.shift()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (found.length >= limit) break
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (queue.length < 64) queue.push(full)
      } else {
        found.push(full)
      }
    }
  }
  return found
}

/**
 * Inspect a bounded list of child files and return the ones still labeled Low.
 *
 * @param {string[]} paths - child files to check.
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options] - cancellation and budget.
 * @returns {Promise<string[]>} the still-Low subset.
 */
async function lowChildren(paths, options = {}) {
  const low = []
  for (const path of paths) {
    const report = await inspectDirectory(path, options)
    if (report.low) low.push(path)
  }
  return low
}

/**
 * Run `icacls` once and normalize success/failure into one shape. `icacls`
 * exits 0 even when individual files failed, so the caller verifies the label
 * itself instead of trusting the exit code.
 *
 * @param {string[]} args - argv after the executable.
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options] - cancellation and budget.
 * @returns {Promise<{text: string, error?: string}>}
 */
async function runIcacls(args, options = {}) {
  try {
    const result = await run(ICACLS, args, {
      windowsHide: true,
      timeout: options.timeoutMs ?? 180_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'buffer',
      ...options.signal === undefined ? {} : { signal: options.signal },
    })
    return { text: decodeConsole(result.stdout) + decodeConsole(result.stderr) }
  } catch (error) {
    const text = decodeConsole(error?.stdout) + decodeConsole(error?.stderr)
    const detail = text.trim().split(/\r?\n/).filter((line) => line.trim() !== '').pop() ?? ''
    return { text, error: detail === '' ? messageOf(error) : detail.trim() }
  }
}

const UTF8_DECODER = new TextDecoder('utf-8')
let consoleDecoder

/**
 * Decode one native console buffer. `icacls` writes in the console code page
 * (GBK on a Chinese Windows), not UTF-8; try UTF-8 first and fall back to GBK
 * only when the buffer is not valid UTF-8, so path names in reports stay
 * readable instead of turning into replacement characters.
 *
 * @param {Buffer|Uint8Array|string|undefined} buffer - captured output.
 * @returns {string} decoded text.
 */
function decodeConsole(buffer) {
  if (buffer === undefined || buffer === null) return ''
  if (typeof buffer === 'string') return printable(buffer)
  if (buffer.length === 0) return ''
  const utf8 = UTF8_DECODER.decode(buffer)
  if (!utf8.includes('\uFFFD')) return printable(utf8)
  try {
    consoleDecoder ??= new TextDecoder('gbk')
    return printable(consoleDecoder.decode(buffer))
  } catch {
    return printable(utf8)
  }
}

/** Strip replacement characters a codepage-mismatched console buffer introduces. */
function printable(text) {
  return String(text ?? '').replace(/\uFFFD/g, '')
}

/**
 * Human-readable error text for a Node or Win32 failure.
 *
 * @param {unknown} error - thrown value.
 * @returns {string} one-line message.
 */
export function messageOf(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (error instanceof Error) return error.message
  return String(error)
}
