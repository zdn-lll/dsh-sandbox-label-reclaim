/**
 * Browser half of `dsh-sandbox-label-reclaim`.
 *
 * Mounts the `sandboxWorkspaceLabel` Remote namespace and registers a switch in
 * `conversation.input.left` — the composer toolbar's left control group, next
 * to the permission chip. The switch reads and flips the Host-side per-workspace
 * setting through the Remote methods `getState` and `setLow`.
 *
 * ON (default) leaves the workspace to DSH: its sandbox may stamp the folder
 * with the Low integrity label. OFF keeps the folder at Medium integrity, so an
 * installer started from it can write to %TEMP% again.
 *
 * Every session of one workspace resolves the same Host-side record, and the
 * component re-reads it every few seconds so two open sessions show the same
 * state.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sandbox-label-reclaim',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    // The module table provides zod; keep a stub so a missing entry only
    // degrades parameter projection instead of killing the whole button.
    let zod
    try {
      zod = require('zod')
    } catch {
      zod = undefined
    }
    const stringSchema = () => (zod === undefined ? {} : zod.z.string())
    const booleanSchema = () => (zod === undefined ? {} : zod.z.boolean())

    const PACKAGE = 'dsh-sandbox-label-reclaim'
    const NS = 'sandbox-label-reclaim'
    const SLOT = 'conversation.input.left'
    const ENTRY_ID = 'sandbox-label-toggle'
    const BUTTON_ID = 'dsh-sandbox-label-toggle'
    const POLL_MS = 5000

    const DICTIONARY = {
      zh: {
        label: 'Low 标签',
        labelBlocked: '已保持 Medium',
        tipAllow: '本工作区已打上 Low 完整性标签。点击关闭：文件夹恢复 Medium，从里面启动的安装包不再报“拒绝访问”。',
        tipBlocked: '本工作区保持 Medium 完整性。点击打开：插件会重新打上 Low 标签（DSH 沙箱依赖它；装安装包时请保持关闭）。',
        switching: '正在切换本工作区的 Low 标签…',
        loading: '正在读取本工作区的 Low 标签开关…',
        readError: '读取本工作区的 Low 标签开关失败，点击重试',
        writeError: '切换失败，已恢复原状态；点击重试',
      },
      en: {
        label: 'Low label',
        labelBlocked: 'Medium kept',
        tipAllow: 'This workspace carries the Low integrity label. Click to switch it off and keep the folder at Medium, so installers started there stop failing with access denied.',
        tipBlocked: 'This workspace is kept at Medium integrity. Click to apply the Low label again (DSH\'s sandbox relies on it; keep it off while running installers).',
        switching: 'Switching this workspace\'s Low label…',
        loading: 'Reading this workspace\'s Low label switch…',
        readError: 'Could not read this workspace\'s Low label switch. Click to retry.',
        writeError: 'Could not switch. The previous state was restored; click to retry.',
      },
    }

    /** Result placeholder: the browser passes the Host value through untouched. */
    const resultCodec = (name) => ({
      mode: 'strict',
      typeSymbol: `${PACKAGE}#${name}`,
      create: () => ({}),
    })

    /** One plain JSON string parameter (the calling session id). */
    const stringParameter = (name, wire, description) => ({
      name,
      wire,
      description,
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
        create: () => stringSchema(),
        jsonSchema: { type: 'string' },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
        create: () => stringSchema(),
        jsonSchema: { type: 'string' },
      },
    })

    /** One plain JSON boolean parameter. */
    const booleanParameter = (name, wire, description) => ({
      name,
      wire,
      description,
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: `${PACKAGE}#boolean`,
        create: () => booleanSchema(),
        jsonSchema: { type: 'boolean' },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: `${PACKAGE}#boolean`,
        create: () => booleanSchema(),
        jsonSchema: { type: 'boolean' },
      },
    })

    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: [
        {
          id: `${PACKAGE}#sandboxWorkspaceLabel/getState`,
          service: 'sandboxWorkspaceLabel',
          namespace: 'sandboxWorkspaceLabel',
          method: 'getState',
          description: 'Read the Low-integrity-label switch of the caller\'s workspace.',
          invocation: { kind: 'direct' },
          parameters: [stringParameter('sessionId', 'sessionId', 'The calling session; the Host resolves its workspace.')],
          result: resultCodec('getState:result'),
        },
        {
          id: `${PACKAGE}#sandboxWorkspaceLabel/setLow`,
          service: 'sandboxWorkspaceLabel',
          namespace: 'sandboxWorkspaceLabel',
          method: 'setLow',
          description: 'Persist and enforce the Low-integrity-label switch of the caller\'s workspace.',
          invocation: { kind: 'direct' },
          parameters: [
            stringParameter('sessionId', 'sessionId', 'The calling session; the Host resolves its workspace.'),
            booleanParameter('low', 'low', 'true keeps the Low label (default); false keeps the workspace at Medium.'),
          ],
          result: resultCodec('setLow:result'),
        },
      ],
    }

    const CSS = [
      '.dsh-sl-toggle{display:inline-flex;box-sizing:border-box;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;',
      'border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;',
      'font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;flex:none;cursor:pointer;',
      'transition:color .12s,background-color .12s,box-shadow .12s}',
      '.dsh-sl-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-sl-toggle:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dsh-sl-toggle:disabled{opacity:.55;cursor:default}',
      '.dsh-sl-icon{display:inline-flex;flex:none}',
      '.dsh-sl-icon svg{display:block;width:14px;height:14px}',
      '.dsh-sl-label{pointer-events:none}',
      '.dsh-sl-dot{box-sizing:border-box;flex:none;width:6px;height:6px;border-radius:50%;border:1px solid currentColor;opacity:.55;',
      'transition:background-color .12s,box-shadow .12s,opacity .12s}',
      // OFF = the workspace is kept Medium: the safe, deliberate state.
      '#dsh-sandbox-label-toggle[data-state=off]{color:var(--prts-green,var(--dsw-alias-state-success-primary,#2fb67c)) !important;',
      'background:color-mix(in srgb,var(--prts-green,var(--dsw-alias-state-success-primary,#2fb67c)) 14%,transparent) !important;',
      'box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--prts-green,var(--dsw-alias-state-success-primary,#2fb67c)) 45%,transparent) !important}',
      '#dsh-sandbox-label-toggle[data-state=off] .dsh-sl-dot{background:currentColor !important;opacity:1}',
      '#dsh-sandbox-label-toggle[data-state=error]{color:var(--dsw-alias-state-error-primary,#e5484d) !important}',
      '#dsh-sandbox-label-toggle[data-state=error] .dsh-sl-dot{background:currentColor !important;opacity:1}',
      '@container (width<=520px){.dsh-sl-label{display:none}}',
    ].join('')

    /** Inject this plugin's stylesheet once; class names stay plugin-prefixed. */
    function installStyles() {
      if (typeof document === 'undefined') return
      const tagId = `${PACKAGE}/sandbox-label.css`
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    const SHIELD = h(
      'svg',
      { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
      h('path', {
        d: 'M8 1.4 13.4 3.3v4.3c0 3.2-2.1 5.6-5.4 6.6-3.3-1-5.4-3.4-5.4-6.6V3.3L8 1.4Z',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.4',
        'stroke-linejoin': 'round',
      }),
      h('path', {
        d: 'M5.6 7.4 7.1 9l3.3-3.4',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.4',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    )

    /** Keep the composer caret in the editor when the switch is clicked. */
    function keepFocus(event) {
      event.preventDefault()
    }

    /**
     * The switch: optimistic flip, the Host answer as the final truth, and a
     * periodic re-read so another session's change shows up here too.
     */
    function ToggleButton(props) {
      const { t, api, sessionId } = props
      const [phase, setPhase] = React.useState('loading')
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const alive = React.useRef(true)

      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const read = React.useCallback(() => {
        if (typeof sessionId !== 'string' || sessionId === '') {
          setPhase('error')
          return
        }
        let pending
        try {
          pending = Promise.resolve(api().getState(sessionId))
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending
          .then((remote) => {
            if (!alive.current) return
            if (!remote.ok || remote.value?.known !== true) {
              setPhase('error')
              setFailed(false)
              return
            }
            setPhase(remote.value.low === true ? 'on' : 'off')
            setFailed(false)
          })
          .catch(() => {
            if (alive.current) setPhase('error')
          })
      }, [api, sessionId])

      React.useEffect(() => read(), [read])

      React.useEffect(() => {
        const timer = setInterval(read, POLL_MS)
        const onVisible = () => {
          if (document.visibilityState === 'visible') read()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [read])

      const click = () => {
        if (busy) return
        if (phase === 'loading') return
        if (phase === 'error') {
          setFailed(false)
          read()
          return
        }
        const previous = phase
        const next = previous === 'on' ? 'off' : 'on'
        setBusy(true)
        setFailed(false)
        setPhase(next)
        let pending
        try {
          pending = Promise.resolve(api().setLow(sessionId, next === 'on'))
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending
          .then((remote) => {
            if (!remote.ok) throw new Error(remote.error?.message ?? 'setLow failed')
            setPhase(remote.value?.low === true ? 'on' : 'off')
            setFailed(remote.value?.ok === false)
          })
          .catch(() => {
            setPhase(previous)
            setFailed(true)
          })
          .then(() => {
            setBusy(false)
          })
      }

      const allow = phase === 'on'
      const dataState = phase === 'loading' ? 'off' : failed ? 'error' : phase
      const title = failed
        ? t('writeError')
        : phase === 'loading'
          ? t('loading')
          : phase === 'error'
            ? t('readError')
            : busy
              ? t('switching')
              : allow
                ? t('tipAllow')
                : t('tipBlocked')

      return h(
        'button',
        {
          type: 'button',
          id: BUTTON_ID,
          className: 'dsh-sl-toggle',
          'data-state': dataState,
          'data-low': allow ? 'true' : 'false',
          role: 'switch',
          'aria-checked': allow,
          'aria-label': `${t('label')}: ${allow ? 'on' : 'off'}`,
          title,
          disabled: busy || phase === 'loading',
          onMouseDown: keepFocus,
          onClick: click,
        },
        h('span', { className: 'dsh-sl-icon' }, SHIELD),
        h('span', { className: 'dsh-sl-label' }, allow ? t('label') : t('labelBlocked')),
        h('span', { className: 'dsh-sl-dot', 'aria-hidden': 'true' }),
      )
    }

    async function apply(ctx) {
      installStyles()
      ctx.effect(() => ctx.locale.register(NS, DICTIONARY, 'sandbox-label-reclaim:dictionary'), 'sandbox-label.locale')
      await ctx.remote.$mount(CONTRIBUTION)
      const t = ctx.locale.bind(NS)
      const namespaceApi = () => {
        const namespace = ctx.get('remote.sandboxWorkspaceLabel')
        if (namespace === undefined) throw new Error('the sandboxWorkspaceLabel Remote namespace is not mounted')
        return namespace
      }
      ctx.effect(
        () =>
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register(
              {
                name: SLOT,
                id: ENTRY_ID,
                order: 1,
                locale: NS,
                registrant: PACKAGE,
                inject: () => ({ api: namespaceApi }),
              },
              ToggleButton,
            ),
          ),
        'sandbox-label.slot',
      )
    }

    exports.inject = ['slots', 'locale', 'remote']
    exports.apply = apply
    return module.exports
  },
})
