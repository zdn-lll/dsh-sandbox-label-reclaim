/**
 * Host half of `dsh-sandbox-label-reclaim`.
 *
 * DSH's Windows sandbox stamps every workspace folder with an inheritable Low
 * mandatory label and never removes it (the security descriptor doubles as its
 * cross-session grant cache). An executable inside such a folder then starts at
 * Low integrity and cannot write to the Medium `%TEMP%`, so installers fail
 * with "error 5: access denied".
 *
 * This plugin does not reclaim anything on its own. It owns one per-workspace
 * switch — "allow DSH's Low label on this workspace?" — and exposes it to the
 * composer toolbar through the `sandboxWorkspaceLabel` Remote namespace. While
 * the switch is ON (the default) the plugin is inert. While it is OFF the
 * workspace is kept at Medium integrity: set immediately, and again whenever
 * DSH re-labels it during a sandboxed write (after the agent goes idle, on
 * session close, at startup, and at Host exit).
 *
 * Every session resolves the same workspace path, so all sessions of one
 * workspace read and write the same switch state.
 *
 * @module dsh-sandbox-label-reclaim
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyLowLabel, checkRepairable, inspectDirectory, messageOf, repairDirectory } from './lib/reclaim.js'

/** Stable prototype property the Typert protocol reads Remote markers from. */
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'
/** Cordis service key, also the Remote namespace name. */
const SERVICE_KEY = 'sandboxWorkspaceLabel'
/** Plugin data directory under the harness home. */
const STATE_DIRECTORY = 'sandbox-label-reclaim'
/** Diagnostic log next to the exit janitor state, in %TEMP%. */
const LOG_DIRECTORY = join(tmpdir(), 'dsh-sandbox-label-reclaim')

/** Cordis plugin name. */
export const name = 'sandbox-label-reclaim'
/** The tool registry is the only required service; agents/workingDirectory are read optionally. */
export const inject = ['tools']

const ACTIONS = ['status', 'set']

/**
 * Normalize the row config into the plugin's defaults.
 *
 * @param {unknown} raw - the Loader row's `config`.
 * @returns {object} effective config.
 */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const number = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback)
  return {
    repairOnIdle: input.repairOnIdle !== false,
    repairOnExit: input.repairOnExit !== false,
    deep: input.deep === true,
    timeoutMinutes: number(input.timeoutMinutes, 30),
    idleDelayMs: number(input.idleDelayMs, 1200),
    dshHome: typeof input.dshHome === 'string' && input.dshHome.length > 0 ? input.dshHome : undefined,
  }
}

/**
 * Resolve the harness home the same way the shipped plugins do.
 *
 * @param {string|undefined} explicit - configured `dshHome`.
 * @returns {string} absolute harness home.
 */
function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.dsh')
}

/**
 * Append one diagnostic line to the plugin log.
 *
 * @param {string} line - text to append.
 */
function trace(line) {
  try {
    mkdirSync(LOG_DIRECTORY, { recursive: true })
    appendFileSync(join(LOG_DIRECTORY, 'plugin.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // Logging must never break the switch.
  }
}

/**
 * Per-workspace Low-label switch plus the enforcement that makes OFF true.
 */
class SandboxWorkspaceLabelService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - owning context.
   * @param {object} config - normalized config.
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.file = join(resolveDshHome(config.dshHome), STATE_DIRECTORY, 'workspaces.json')
    /** @type {Map<string, {path: string, low: boolean, updatedAt: string}>} */
    this.entries = new Map()
    /** key -> in-flight reclaim promise. */
    this.busy = new Map()
    this.timers = new Set()
    this.stopped = false
    this.startedAt = Date.now()
    this.typertRemote = { service: this, serviceKey: SERVICE_KEY, namespace: SERVICE_KEY }
    this.ready = this.restore()
  }

  /** Read the persisted per-workspace switches once at activation. */
  async restore() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      const workspaces = parsed?.workspaces
      if (workspaces !== null && typeof workspaces === 'object') {
        for (const [key, value] of Object.entries(workspaces)) {
          if (value === null || typeof value !== 'object') continue
          if (typeof value.path !== 'string' || typeof value.low !== 'boolean') continue
          this.entries.set(key, {
            path: value.path,
            low: value.low,
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
          })
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.warn('restore', error)
    }
  }

  /** Log one failure without ever throwing. */
  warn(scope, error) {
    try {
      this.ctx.logger?.warn?.(`[sandbox-label-reclaim] ${scope}: ${messageOf(error)}`)
    } catch {
      // ignore
    }
  }

  /** The caller's workspace directory, resolved from the live session. */
  workspaceOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const agents = this.ctx.get?.('agents')
    const agent = agents?.get?.(sessionId)
    if (agent === undefined) return undefined
    const workingDirectory = this.ctx.get?.('workingDirectory')
    try {
      const directory = workingDirectory?.get?.(agent.session) ?? agent.session?.header?.cwd
      return typeof directory === 'string' && directory !== '' ? resolve(directory) : undefined
    } catch {
      return undefined
    }
  }

  /** The setting for one workspace; absent means ON (DSH's default behavior). */
  settingOf(directory) {
    return this.entries.get(directory.toLowerCase()) ?? { path: directory, low: true, updatedAt: '' }
  }

  /** Persist one workspace's switch through a same-directory rename. */
  async write(directory, low) {
    const key = directory.toLowerCase()
    this.entries.set(key, { path: directory, low, updatedAt: new Date().toISOString() })
    await mkdir(dirname(this.file), { recursive: true })
    const body = { version: 1, workspaces: Object.fromEntries(this.entries) }
    const temp = `${this.file}.${process.pid.toString(36)}.tmp`
    await writeFile(temp, JSON.stringify(body, null, 2), 'utf8')
    try {
      await rename(temp, this.file)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    trace(`switch ${low ? 'ON ' : 'OFF'} ${directory}`)
  }

  /** Whether any live agent currently works in `directory`. */
  hasLiveAgent(directory, exceptSessionId) {
    const agents = this.ctx.get?.('agents')
    const workingDirectory = this.ctx.get?.('workingDirectory')
    let list = []
    try {
      list = agents?.list?.() ?? []
    } catch {
      return true
    }
    for (const agent of list) {
      try {
        if (exceptSessionId !== undefined && agent.session?.id === exceptSessionId) continue
        const current = workingDirectory?.get?.(agent.session) ?? agent.session?.header?.cwd
        if (typeof current === 'string' && resolve(current).toLowerCase() === directory.toLowerCase()) return true
      } catch {
        // A closing agent has no readable session; ignore it.
      }
    }
    return false
  }

  /**
   * Run one label write per workspace path, serialized against every other
   * request for the same path, and log the outcome.
   *
   * @param {string} directory - workspace root.
   * @param {string} kind - log label (`reclaim` / `apply-low`).
   * @param {(absolute: string, timeoutMs: number) => Promise<object>} work - the write.
   */
  runLocked(directory, kind, work) {
    const key = directory.toLowerCase()
    const running = this.busy.get(key)
    if (running !== undefined) return running
    const timeoutMs = this.config.timeoutMinutes * 60_000
    const task = (async () => {
      const guard = checkRepairable(directory)
      if (!guard.ok) return { ok: false, reason: guard.reason }
      const result = await work(guard.absolute, timeoutMs)
      const ok = result.ok === true
      trace(`${kind} ${ok ? 'ok  ' : 'FAIL'} ${guard.absolute}`
        + `${ok ? (result.changed === true ? ' (changed)' : '') : ' :: ' + (result.error ?? result.reason ?? 'unverified')}`)
      return result
    })()
      .catch((error) => {
        trace(`${kind} ERROR ${directory} :: ${messageOf(error)}`)
        return { ok: false, error: messageOf(error) }
      })
      .finally(() => this.busy.delete(key))
    this.busy.set(key, task)
    return task
  }

  /** Keep one workspace at Medium integrity. */
  reclaim(directory) {
    return this.runLocked(directory, 'reclaim', async (absolute, timeoutMs) => {
      const report = await inspectDirectory(absolute, { timeoutMs })
      if (report.low !== true) return { ok: true, changed: false }
      const result = await repairDirectory(absolute, {
        deep: this.config.deep,
        cleanup: false,
        report,
        timeoutMs,
      })
      const ok = result.verified === true
      return { ok, changed: result.changed === true, ...ok ? {} : { error: result.error ?? 'label still present after repair' } }
    })
  }

  /** Put DSH's Low integrity label on one workspace (the switch's ON state). */
  applyLow(directory) {
    return this.runLocked(directory, 'apply-low', async (absolute, timeoutMs) => {
      const report = await inspectDirectory(absolute, { timeoutMs })
      if (report.low === true) return { ok: true, changed: false }
      const result = await applyLowLabel(absolute, {
        deep: this.config.deep,
        report,
        timeoutMs,
      })
      const ok = result.verified === true
      return { ok, changed: result.changed === true, ...ok ? {} : { error: result.error ?? 'label still missing after apply' } }
    })
  }

  /** Reclaim after a short debounce when no live agent is working there. */
  scheduleReclaim(directory, delayMs) {
    if (this.stopped) return
    const key = directory.toLowerCase()
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (this.stopped) return
      if (this.settingOf(directory).low !== false) return
      if (this.hasLiveAgent(directory)) return
      void this.reclaim(directory)
    }, delayMs)
    this.timers.add(timer)
  }

  /**
   * Re-assert every stored switch at startup: OFF workspaces are reclaimed
   * (unless a live session is using them), ON workspaces get the Low label
   * back. An absent record means DSH's default and is left alone.
   */
  async sweepStored(reason) {
    for (const entry of [...this.entries.values()]) {
      if (this.stopped) return
      const result = entry.low === true
        ? await this.applyLow(entry.path)
        : this.hasLiveAgent(entry.path)
          ? { ok: true }
          : await this.reclaim(entry.path)
      trace(`sweep(${reason}) ${entry.path} low=${entry.low} ok=${result.ok}`)
    }
  }

  /** Remote `getState`: the caller's workspace switch. */
  async getState(sessionId) {
    await this.ready
    const directory = this.workspaceOf(sessionId)
    if (directory === undefined) {
      this.noteRemoteCall('getState', undefined, 'no-workspace')
      return { known: false, low: true, path: '', busy: false, explicit: false }
    }
    const setting = this.entries.get(directory.toLowerCase())
    if (setting !== undefined) {
      this.noteRemoteCall('getState', directory, `low=${setting.low} explicit=true`)
      return {
        known: true,
        path: directory,
        low: setting.low,
        explicit: true,
        busy: this.busy.has(directory.toLowerCase()),
        updatedAt: setting.updatedAt,
      }
    }
    // No stored switch: report what the folder actually is, so a workspace DSH
    // never labeled does not show ON while it is Medium.
    let low = true
    try {
      const report = await inspectDirectory(directory, { timeoutMs: 20_000 })
      low = report.low === true
    } catch {
      low = true
    }
    this.noteRemoteCall('getState', directory, `low=${low} explicit=false`)
    return { known: true, path: directory, low, explicit: false, busy: this.busy.has(directory.toLowerCase()) }
  }

  /** One log line per Remote call burst; proves the browser half reached the Host. */
  noteRemoteCall(method, directory, detail) {
    const now = Date.now()
    if (this.lastRemoteCall !== undefined
      && this.lastRemoteCall.method === method
      && this.lastRemoteCall.directory === directory
      && this.lastRemoteCall.detail === detail
      && now - this.lastRemoteCall.at < 30_000) {
      return
    }
    this.lastRemoteCall = { method, directory, detail, at: now }
    trace(`remote ${method} ${directory ?? '(unknown session)'}${detail === undefined ? '' : ' ' + detail}`)
  }

  /** Remote `setLow`: persist the switch and enforce it immediately when OFF. */
  async setLow(sessionId, low) {
    await this.ready
    if (typeof low !== 'boolean') throw new Error('low must be a boolean')
    const directory = this.workspaceOf(sessionId)
    this.noteRemoteCall('setLow', directory)
    if (directory === undefined) throw new Error('this session has no workspace directory')
    return this.setLowForPath(directory, low)
  }

  /**
   * Persist one workspace's switch by path and apply it immediately: ON puts
   * the Low label back, OFF restores Medium integrity.
   */
  async setLowForPath(directory, low) {
    await this.ready
    if (typeof low !== 'boolean') throw new Error('low must be a boolean')
    const absolute = resolve(directory)
    await this.write(absolute, low)
    const result = low === true ? await this.applyLow(absolute) : await this.reclaim(absolute)
    return {
      known: true,
      path: absolute,
      low,
      busy: false,
      ok: result.ok,
      ...result.ok ? {} : { error: result.error ?? result.reason },
    }
  }

  /** Wire lifecycle hooks once, from apply(). */
  start() {
    if (this.config.repairOnIdle) {
      this.ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle' || this.stopped) return
        let directory
        try {
          directory = this.ctx.get?.('workingDirectory')?.get?.(agent.session) ?? agent.session?.header?.cwd
        } catch {
          return
        }
        if (typeof directory !== 'string' || directory === '') return
        const absolute = resolve(directory)
        if (this.settingOf(absolute).low !== false) return
        this.scheduleReclaim(absolute, this.config.idleDelayMs)
      })
    }
    this.ctx.on('agent/disposed', ({ agent }) => {
      if (this.stopped) return
      let directory
      try {
        directory = this.ctx.get?.('workingDirectory')?.get?.(agent.session) ?? agent.session?.header?.cwd
      } catch {
        return
      }
      if (typeof directory !== 'string' || directory === '') return
      const absolute = resolve(directory)
      if (this.settingOf(absolute).low !== false) return
      this.scheduleReclaim(absolute, 800)
    })
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      void this.sweepStored('startup')
    }, 5_000)
    this.timers.add(timer)
  }

  /** Stop timers and hand the remaining OFF workspaces to the exit janitor. */
  stop() {
    this.stopped = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    const targets = [...this.entries.values()].filter((entry) => entry.low === false).map((entry) => entry.path)
    if (this.config.repairOnExit && targets.length > 0) spawnExitJanitor(targets, this.config)
  }
}

/** Remote markers read by the Gateway's source-mode fallback. */
Object.defineProperty(SandboxWorkspaceLabelService.prototype, REMOTE_METHODS, {
  configurable: true,
  value: {
    version: 1,
    methods: [
      { method: 'getState', invocation: { kind: 'direct' } },
      { method: 'setLow', invocation: { kind: 'direct' } },
    ],
  },
})

/**
 * Spawn the detached janitor that outlives this Host and reclaims the
 * workspaces whose switch is OFF.
 *
 * @param {string[]} targets - workspace roots to reclaim.
 * @param {object} config - normalized config.
 */
function spawnExitJanitor(targets, config) {
  const statePath = join(LOG_DIRECTORY, `exit-${process.pid}.json`)
  try {
    mkdirSync(LOG_DIRECTORY, { recursive: true })
    writeFileSync(statePath, JSON.stringify({
      parentPid: process.pid,
      delayMs: 2200,
      deep: config.deep,
      cleanup: false,
      targets,
    }, null, 2), 'utf8')
  } catch (error) {
    trace(`exit janitor state :: ${messageOf(error)}`)
    return
  }
  const helper = join(dirname(fileURLToPath(import.meta.url)), 'exit-repair.mjs')
  try {
    const child = spawn(process.execPath, [helper, statePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    child.unref()
  } catch (error) {
    trace(`exit janitor spawn :: ${messageOf(error)}`)
  }
}

/**
 * Build the `sandbox_workspace_label` tool over the service: a scripted way to
 * read and flip the same switch the composer control uses.
 *
 * @param {SandboxWorkspaceLabelService} service - the plugin service.
 */
function createTool(service) {
  return {
    name: 'sandbox_workspace_label',
    description:
      'Read or flip this workspace\'s Windows "Low integrity label". ON applies the same inheritable Low label DSH\'s '
      + 'sandbox uses (executables there then run restricted); OFF restores Medium integrity so installers started from '
      + 'the folder can write to %TEMP% again. The setting is per workspace, shared by every session in it, kept in a small '
      + 'state file, and re-asserted at startup and after a sandboxed write. The same switch is in the composer toolbar.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'status = read this workspace\'s switch and every stored switch; set = change this workspace (or the given path).',
        },
        low: {
          type: 'boolean',
          description: 'Required for set: true keeps the Low label (DSH default), false keeps the workspace at Medium.',
        },
        path: {
          type: 'string',
          description: 'Workspace root for set; defaults to the calling session\'s workspace.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string' },
          known: { type: 'boolean' },
          path: { type: 'string' },
          low: { type: 'boolean' },
          ok: { type: 'boolean' },
          error: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                low: { type: 'boolean' },
                updatedAt: { type: 'string' },
              },
              required: ['path', 'low'],
            },
          },
        },
        required: ['summary'],
      },
      render: (args, value) => [{ type: 'text', text: value.summary }],
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : ''
      if (!ACTIONS.includes(action)) throw new Error(`sandbox_workspace_label: unknown action ${JSON.stringify(args?.action)}`)
      if (process.platform !== 'win32') {
        return { summary: `The Low integrity label mechanism is Windows-only; this Host runs on ${process.platform}.` }
      }
      await service.ready
      const explicit = typeof args?.path === 'string' && args.path.trim() !== '' ? resolve(args.path) : undefined
      let current
      if (explicit !== undefined) {
        const setting = service.settingOf(explicit)
        current = { known: true, path: explicit, low: setting.low, busy: false }
      } else {
        let sessionId = exec?.agent?.session?.id
        current = await service.getState(sessionId)
      }

      if (action === 'status') {
        const entries = [...service.entries.values()].map((entry) => ({ path: entry.path, low: entry.low, updatedAt: entry.updatedAt }))
        const lines = [
          current.known
            ? `Workspace ${current.path}: Low label ${current.low ? 'ON (kept Low)' : 'OFF (kept at Medium)'}${current.busy ? ', writing now' : ''}.`
            : 'This session has no resolvable workspace directory.',
          ...entries.length === 0 ? ['No workspace has a stored switch; every workspace uses the ON default.'] : entries.map((entry) => `- ${entry.path}: ${entry.low ? 'ON' : 'OFF'} (${entry.updatedAt})`),
        ]
        return {
          summary: lines.join('\n'),
          ...current.known ? { known: true, path: current.path, low: current.low } : { known: false },
          entries,
        }
      }

      if (typeof args?.low !== 'boolean') throw new Error('sandbox_workspace_label: set requires a boolean low')
      const directory = explicit ?? (exec?.agent ? (() => {
        try {
          return service.workspaceOf(exec.agent.session?.id)
        } catch {
          return undefined
        }
      })() : undefined)
      if (directory === undefined) throw new Error('sandbox_workspace_label: no workspace directory for this session; pass path')
      const result = await service.setLowForPath(directory, args.low)
      return {
        summary: `Workspace ${result.path}: Low label now ${args.low ? 'ON' : 'OFF'}${result.ok ? '' : ` — reclaim failed: ${result.error ?? 'unknown error'}`}.`,
        known: true,
        path: result.path,
        low: args.low,
        ok: result.ok,
        ...result.error === undefined ? {} : { error: result.error },
        entries: [],
      }
    },
  }
}

/**
 * Register the workspace switch service, its Remote namespace, the enforcement
 * hooks, and the scripted tool.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} rawConfig - the Loader row's config.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const service = new SandboxWorkspaceLabelService(ctx, config)
  ctx.provide(SERVICE_KEY, service)
  ctx.tools.register(createTool(service))
  service.start()
  ctx.effect(() => () => service.stop())
  void service.ready
  trace('activate')
}
