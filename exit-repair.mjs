/**
 * Detached exit janitor for `dsh-sandbox-label-reclaim`.
 *
 * The Host spawns this file with `detached: true` while it shuts down. It waits
 * for the Host process to disappear (so no confined child is still writing),
 * then restores Medium integrity on every folder the Host ever opened as a DSH
 * workspace. Running detached means a crash, a force-kill, or an update-triggered
 * quit all still reclaim the labels.
 *
 * Arguments: one path to a JSON state file:
 *   { parentPid, delayMs, deep, cleanup, targets: string[] }
 *
 * It never throws: failures are appended to a sibling `.log` file next to the
 * state file, because there is no terminal to print to.
 *
 * @module dsh-sandbox-label-reclaim/exit-repair
 */

import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { inspectDirectory, repairDirectory } from './lib/reclaim.js'

const statePath = process.argv[2]

/**
 * Poll whether a process is still alive the way Node reports it on Windows.
 *
 * @param {number} pid - process id to probe.
 * @returns {boolean} true when the process still exists.
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means it exists but we may not signal it — still alive.
    return error?.code === 'EPERM'
  }
}

/** @param {number} ms - delay. @returns {Promise<void>} resolves after the delay. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Append one line to the janitor log beside the state file.
 *
 * @param {string} line - text to append.
 */
function note(line) {
  try {
    appendFileSync(statePath + '.log', `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // A janitor that cannot log still repairs; never let logging abort it.
  }
}

async function main() {
  if (typeof statePath !== 'string' || statePath === '') return
  let state
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return
  }
  const parentPid = Number(state.parentPid)
  const delayMs = Number.isFinite(state.delayMs) ? state.delayMs : 2000
  const targets = Array.isArray(state.targets) ? state.targets.filter((item) => typeof item === 'string') : []

  // Wait for the Host to exit: its confined children die with it, and revoking
  // a label under a live child would remove its write allowance.
  const deadline = Date.now() + 20_000
  while (Number.isFinite(parentPid) && parentPid > 0 && isAlive(parentPid) && Date.now() < deadline) {
    await sleep(250)
  }
  if (Number.isFinite(parentPid) && parentPid > 0 && isAlive(parentPid)) {
    // The Host is still running: this was a plugin reload or a failed quit, not
    // a shutdown. Repairing now would race the live sandbox, so stand down.
    note('aborted: host still alive after grace period')
    return
  }
  await sleep(delayMs)

  let repaired = 0
  let failed = 0
  for (const target of targets) {
    try {
      const report = await inspectDirectory(target)
      const needsWork = report.low === true
        || (state.cleanup === true && (report.sandboxAces.length > 0 || report.ambientDeleteDeny === true))
      if (!needsWork) continue
      const result = await repairDirectory(target, {
        deep: state.deep === true,
        cleanup: state.cleanup === true,
        report,
      })
      if (result.verified === true && result.changed === true) {
        repaired += 1
        note(`repaired ${target}`)
      } else if (result.verified !== true) {
        failed += 1
        note(`repair incomplete ${target}${result.error === undefined ? '' : ' :: ' + result.error}`)
      }
    } catch (error) {
      failed += 1
      note(`failed ${target} :: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  note(`done repaired=${repaired} failed=${failed} targets=${targets.length}`)
}

await main()
try {
  rmSync(statePath, { force: true })
} catch {
  // Leaving the state file behind is harmless; the next run overwrites it.
}
process.exit(0)
