/**
 * Client half of `@dsh-instant/dsh-android-linux-userland` (standard `dsh.client` plugin).
 *
 * Registers the "Linux 环境" sidebar entry (`sidebar.panellist`) and keyed `main`
 * panel for managing the optional, on-demand Linux rootfs:
 * 1. Displays active execution mode (`tawcroot` guest vs lightweight static `bash`);
 * 2. Downloads the arm64 rootfs tarball with live progress bar + mandatory SHA-256 check;
 * 3. Allows toggling guest mode on/off, probing (`uname`, `python3`, `git`), and
 *    cleaning the downloaded rootfs to reclaim phone storage.
 *
 * @module @dsh-instant/dsh-android-linux-userland/client
 */

window.__ModuleLoader__.load({
  id: '@dsh-instant/dsh-android-linux-userland',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    async function apiGet(path) {
      const response = await fetch(path, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      const data = await response.json();
      if (!response.ok || data.ok === false) {
        throw new Error(data.message || `HTTP ${response.status}`);
      }
      return data;
    }

    async function apiPost(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body || {}),
      });
      const data = await response.json();
      if (!response.ok || data.ok === false) {
        const err = new Error(data.message || `HTTP ${response.status}`);
        err.code = data.code;
        throw err;
      }
      return data;
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      const units = ['B', 'KiB', 'MiB', 'GiB'];
      let val = bytes;
      let idx = 0;
      while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx += 1;
      }
      return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
    }

    function TerminalIcon() {
      return h(
        'svg',
        {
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
        h('rect', { x: 2, y: 4, width: 20, height: 16, rx: 2 }),
        h('polyline', { points: '6 10 10 13 6 16' }),
        h('line', { x1: 12, y1: 16, x2: 18, y2: 16 }),
      );
    }

    const styles = {
      root: {
        padding: '16px 14px 32px',
        maxWidth: 680,
        margin: '0 auto',
        display: 'grid',
        gap: 14,
        fontSize: 14,
      },
      card: {
        border: '1px solid var(--border, #e2e5e9)',
        borderRadius: 12,
        padding: 14,
        background: 'var(--card, transparent)',
        display: 'grid',
        gap: 10,
      },
      row: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
      },
      title: { margin: 0, fontSize: 17, fontWeight: 600 },
      subtitle: { margin: 0, fontSize: 12, opacity: 0.75, lineHeight: 1.45 },
      badge: {
        fontSize: 11,
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid var(--border, #d0d7de)',
      },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        wordBreak: 'break-all',
      },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--border, #cfd4da)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      btnPrimary: {
        padding: '8px 12px',
        borderRadius: 8,
        border: 'none',
        background: 'var(--primary, #0b57d0)',
        color: '#fff',
        font: 'inherit',
        fontWeight: 500,
        cursor: 'pointer',
      },
      btnSecondary: {
        padding: '7px 11px',
        borderRadius: 8,
        border: '1px solid var(--border, #cfd4da)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      btnDanger: {
        padding: '7px 11px',
        borderRadius: 8,
        border: '1px solid #d93025',
        background: 'transparent',
        color: '#d93025',
        font: 'inherit',
        cursor: 'pointer',
      },
      progressTrack: {
        width: '100%',
        height: 8,
        borderRadius: 999,
        background: 'var(--border, #e2e5e9)',
        overflow: 'hidden',
      },
      progressFill: {
        height: '100%',
        background: 'var(--primary, #0b57d0)',
        transition: 'width 150ms ease',
      },
      bannerError: {
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid #d93025',
        color: '#d93025',
        fontSize: 13,
      },
      bannerInfo: {
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid #0b57d0',
        fontSize: 13,
      },
      pre: {
        margin: 0,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--border, #e2e5e9)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
    };

    function phaseLabel(phase) {
      switch (phase) {
        case 'downloading':
          return '正在下载 Rootfs…';
        case 'verifying':
          return '正在强制校验 SHA-256…';
        case 'extracting':
          return '正在原子解压 Rootfs…';
        case 'ready':
          return '已就绪';
        case 'error':
          return '上次操作失败';
        default:
          return '未下载（当前为轻量静态 bash 模式）';
      }
    }

    function LinuxUserlandPanel() {
      const [status, setStatus] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [probeOut, setProbeOut] = React.useState('');
      const [url, setUrl] = React.useState('');
      const [sha256, setSha256] = React.useState('');

      const refresh = React.useCallback(async () => {
        try {
          const data = await apiGet('/linux-userland/status');
          const next = data.status;
          setStatus(next);
          setUrl((prev) => (prev === '' && next && next.defaultAsset ? next.defaultAsset.url : prev));
          setSha256((prev) => (prev === '' && next && next.defaultAsset ? next.defaultAsset.sha256 : prev));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        void refresh();
      }, [refresh]);

      React.useEffect(() => {
        if (busy !== 'install') return undefined;
        const id = setInterval(() => {
          void refresh();
        }, 500);
        return () => clearInterval(id);
      }, [busy, refresh]);

      async function handleInstall(event) {
        event.preventDefault();
        setError('');
        setNotice('');
        setBusy('install');
        try {
          const data = await apiPost('/linux-userland/install', {
            url: url.trim(),
            sha256: sha256.trim(),
          });
          setStatus(data.status);
          setNotice('Linux Rootfs 下载、SHA-256 校验与原子解压已完成，完整 Linux 环境已激活。');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          void refresh();
        } finally {
          setBusy('');
        }
      }

      async function handleToggle() {
        if (!status) return;
        setError('');
        setNotice('');
        setBusy('toggle');
        try {
          const data = await apiPost('/linux-userland/toggle', { enabled: !status.enabled });
          setStatus(data.status);
          setNotice(
            data.status.active
              ? '已切换至完整 Linux 环境（tawcroot）。'
              : '已暂停 Linux 环境，当前自动回退为轻量静态 bash 模式。',
          );
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy('');
        }
      }

      async function handleProbe() {
        setError('');
        setNotice('');
        setBusy('probe');
        try {
          const data = await apiPost('/linux-userland/probe', {});
          const out = [
            `执行模式: ${data.guestActive ? 'Linux Guest (tawcroot)' : '轻量静态 bash'}`,
            `退出码: ${data.exitCode}`,
            data.stdout || '',
            data.stderr ? `stderr:\n${data.stderr}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          setProbeOut(out);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy('');
        }
      }

      async function handleClean() {
        setError('');
        setNotice('');
        setBusy('clean');
        try {
          const data = await apiPost('/linux-userland/clean', {});
          setStatus(data.status);
          setProbeOut('');
          setNotice(`已清理 Linux Rootfs，释放空间 ${formatBytes(data.freedBytes)}，已自动回退至轻量静态 bash 模式。`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy('');
        }
      }

      if (loading && !status) {
        return h('div', { style: styles.root }, h('p', null, '正在读取 Linux 环境状态…'));
      }

      const progress = status && status.progress ? status.progress : null;
      const percent = progress && typeof progress.percent === 'number' ? progress.percent : 0;

      return h(
        'div',
        { style: styles.root },
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.row },
            h('h2', { style: styles.title }, 'Linux 工具链环境'),
            h(
              'span',
              {
                style: {
                  ...styles.badge,
                  borderColor: status && status.active ? '#1e8e3e' : '#9aa0a6',
                  color: status && status.active ? '#1e8e3e' : 'inherit',
                },
              },
              status && status.active ? '完整 Linux 环境已启用' : '轻量静态 bash 模式',
            ),
          ),
          h(
            'p',
            { style: styles.subtitle },
            '按需下载 Alpine arm64 Rootfs（含 bash / git / python3 / pip / curl），通过 libdsh_tawcroot.so 在隔离沙箱中执行，仅挂载工作区目录，宿主 dsh-home/ 与 .env 凭据完全不可见。',
          ),
          error ? h('div', { style: styles.bannerError }, error) : null,
          notice ? h('div', { style: styles.bannerInfo }, notice) : null,
          status
            ? h(
                'div',
                { style: { display: 'grid', gap: 4 } },
                h('div', { style: styles.subtitle }, `状态: ${phaseLabel(status.phase)}`),
                h(
                  'div',
                  { style: styles.subtitle },
                  `启动器 (tawcroot): ${status.launcherAvailable ? '就绪' : '缺失（需含 libdsh_tawcroot.so 的构建）'}`,
                ),
                status.installed && status.manifest
                  ? h(
                      'div',
                      { style: { ...styles.subtitle, ...styles.mono } },
                      `已安装: ${status.manifest.distro} ${status.manifest.version} · 占用 ${formatBytes(status.diskBytes)} · SHA256 ${status.manifest.sha256.slice(0, 16)}…`,
                    )
                  : null,
              )
            : null,
          busy === 'install' || (status && (status.phase === 'downloading' || status.phase === 'verifying' || status.phase === 'extracting'))
            ? h(
                'div',
                { style: { display: 'grid', gap: 6 } },
                h(
                  'div',
                  { style: styles.progressTrack },
                  h('div', { style: { ...styles.progressFill, width: `${percent}%` } }),
                ),
                h(
                  'div',
                  { style: styles.subtitle },
                  progress
                    ? `${phaseLabel(status.phase)} ${formatBytes(progress.bytesDownloaded)}${progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)} (${percent}%)` : ''}`
                    : phaseLabel(status ? status.phase : 'downloading'),
                ),
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
            status && status.installed
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnSecondary,
                    disabled: busy !== '',
                    onClick: handleToggle,
                  },
                  status.enabled ? '暂停 Linux 环境（回退静态 bash）' : '启用 Linux 环境',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                style: styles.btnSecondary,
                disabled: busy !== '',
                onClick: handleProbe,
              },
              busy === 'probe' ? '检测中…' : '环境自检 (python3 / git / uname)',
            ),
            status && status.installed
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnDanger,
                    disabled: busy !== '',
                    onClick: handleClean,
                  },
                  busy === 'clean' ? '清理中…' : '清理 Rootfs 释放空间',
                )
              : null,
          ),
          probeOut ? h('pre', { style: styles.pre }, probeOut) : null,
        ),

        h(
          'form',
          { style: styles.card, onSubmit: handleInstall },
          h('strong', null, status && status.installed ? '重新下载 / 更新 Rootfs' : '按需下载并安装 Rootfs'),
          h(
            'label',
            { style: { display: 'grid', gap: 4 } },
            h('span', { style: styles.subtitle }, 'Release 资产 HTTPS 地址（.tar.zst / .tar.gz）'),
            h('input', {
              type: 'url',
              required: true,
              style: styles.input,
              value: url,
              placeholder: 'https://github.com/.../linux-userland-rootfs-arm64.tar.zst',
              onChange: (e) => setUrl(e.target.value),
            }),
          ),
          h(
            'label',
            { style: { display: 'grid', gap: 4 } },
            h('span', { style: styles.subtitle }, 'SHA-256 校验和（强制校验，不匹配将立即拒绝并删除）'),
            h('input', {
              type: 'text',
              required: true,
              style: { ...styles.input, ...styles.mono },
              value: sha256,
              placeholder: '64 位十六进制 SHA-256',
              onChange: (e) => setSha256(e.target.value),
            }),
          ),
          h(
            'button',
            {
              type: 'submit',
              style: styles.btnPrimary,
              disabled: busy !== '',
            },
            busy === 'install' ? '正在下载与校验…' : '下载、校验并安装 Linux Rootfs',
          ),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.register({ name: 'main', key: 'dsh-android-linux-userland' }, LinuxUserlandPanel);
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'dsh-android-linux-userland',
              order: 48,
              label: 'Linux 环境',
            },
            TerminalIcon,
          ),
        );
      },
    };
  },
});
