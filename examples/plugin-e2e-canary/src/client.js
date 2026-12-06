/**
 * Client half of the e2e canary plugin.
 *
 * Plain browser ESM that registers itself with the DSH client module loader.
 * No build-time React: the shell's module table already owns the single React
 * instance, and `require('react')` reads it from there. The factory stays
 * side-effect free — registrations happen in `apply`, scoped to the plugin
 * fiber, so unloading the plugin removes the panel and the composer button.
 * @module @dsh-instant/plugin-e2e-canary/client
 */

window.__ModuleLoader__.load({
  id: '@dsh-instant/plugin-e2e-canary',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATS_URL = '/canary/stats'

    /** Fetch the host route once per invocation and keep the last outcome. */
    function useStats() {
      const [state, setState] = React.useState({ status: 'idle' })
      const load = React.useCallback(async () => {
        setState({ status: 'loading' })
        try {
          const response = await fetch(STATS_URL, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setState({ status: 'ready', stats: await response.json() })
        } catch (error) {
          setState({ status: 'error', message: String((error && error.message) || error) })
        }
      }, [])
      return [state, load]
    }

    const textStyle = { font: 'inherit', margin: 0 }
    const codeStyle = { fontFamily: 'ui-monospace, monospace', fontSize: 12 }

    /** Sidebar entry icon: a small satellite dish, drawn with the shell font metrics. */
    function CanaryIcon() {
      return h('svg', {
        width: 18,
        height: 18,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M4 10a8 8 0 0 1 8-8' }),
        h('path', { d: 'M4 15a13 13 0 0 1 13-13' }),
        h('circle', { cx: 6, cy: 18, r: 2 }),
        h('path', { d: 'M11 18h9' }),
      )
    }

    /** Capability-seam probes: each button calls one canary host route. */
    function AndroidPanel() {
      const [result, setResult] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const call = async (name, label) => {
        setBusy(name)
        setResult(`${label}…`)
        try {
          const response = await fetch(`/canary/android/${name}`, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          const body = await response.json()
          setResult(`${label}: ${JSON.stringify(body)}`)
        } catch (error) {
          setResult(`${label}: ${String((error && error.message) || error)}`)
        } finally {
          setBusy('')
        }
      }
      const button = (name, label) => h('button', {
        type: 'button',
        disabled: busy !== '',
        onClick: () => call(name, label),
      }, label)
      return h('div', null,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          button('haptic', 'Haptic'),
          button('notify', 'Notify'),
          button('info', 'Device info')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 } },
          button('scan', 'Scan QR'),
          button('pick', 'Pick file')),
        h('pre', {
          style: {
            ...codeStyle,
            marginTop: 8,
            maxHeight: 140,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          },
        }, result),
      )
    }

    /** Central panel body: live session stats fetched from the host route. */
    function CanaryPanel() {
      const [state, load] = useStats()
      React.useEffect(() => { load() }, [load])
      const body = (() => {
        if (state.status === 'loading') return h('p', { style: textStyle }, 'Reading session stats…')
        if (state.status === 'error') {
          return h('p', { style: { ...textStyle, color: 'var(--destructive, #c0392b)' } }, `Route failed: ${state.message}`)
        }
        if (state.status !== 'ready') return h('p', { style: textStyle }, 'Not loaded yet.')
        const stats = state.stats
        return h('div', null,
          h('p', { style: textStyle }, `Sessions: ${stats.sessionCount}`),
          h('p', { style: { ...textStyle, ...codeStyle, opacity: 0.7 } },
            `generated ${new Date(stats.generatedAt).toLocaleTimeString()} · ${stats.plugin}`),
          h('ul', { style: { paddingLeft: 20, marginTop: 12 } },
            (stats.sessions || []).map((session) =>
              h('li', { key: session.id, style: codeStyle },
                `${session.id}${session.createdAt ? ` · ${new Date(session.createdAt).toLocaleString()}` : ''}`))),
        )
      })()
      return h('section', { style: { padding: 20, display: 'grid', gap: 12 } },
        h('h2', { style: { ...textStyle, fontSize: 18 } }, 'E2E canary'),
        body,
        h(AndroidPanel, null),
        h('div', null,
          h('button', { type: 'button', onClick: load, disabled: state.status === 'loading' }, 'Refresh stats')),
      )
    }

    /** Chat-page slot: a compact button that calls the same route and echoes the count. */
    function CanaryComposerButton() {
      const [state, load] = useStats()
      const label = state.status === 'ready'
        ? `canary: ${state.stats.sessionCount} session${state.stats.sessionCount === 1 ? '' : 's'}`
        : state.status === 'error' ? `canary: ${state.message}` : 'canary: ping host'
      return h('button', {
        type: 'button',
        onClick: load,
        disabled: state.status === 'loading',
        title: 'Calls GET /canary/stats through the host web server',
        style: { font: 'inherit', fontSize: 12, padding: '2px 8px', borderRadius: 999, cursor: 'pointer' },
      }, label)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Keyed main panel: selection only needs the `main` key to exist.
        ctx.slots.register({ name: 'main', key: 'plugin-e2e-canary' }, CanaryPanel)
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'plugin-e2e-canary',
          order: 60,
          label: 'E2E canary',
        }, CanaryIcon))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'plugin-e2e-canary',
          order: 90,
        }, CanaryComposerButton))
      },
    }
  },
})
