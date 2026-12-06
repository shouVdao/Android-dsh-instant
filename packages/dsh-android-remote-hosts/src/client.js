/**
 * Client half of `@dsh-instant/dsh-android-remote-hosts` (standard `dsh.client` plugin).
 *
 * Registers the "远程主机" sidebar entry (`sidebar.panellist`) and keyed `main`
 * panel with a 390px-friendly responsive layout supporting:
 * 1. QR login scan (`ctx.android.camera.scanQr` via `POST /remote-hosts/scan-qr`);
 * 2. Paste Token/QR link or manual URL (`direct` transport);
 * 3. Device pairing (opens upstream anonymous pairing page on clean origin);
 * 4. SSH tunnel setup (dedicated `127.0.1.x` isolation, Keystore key management,
 *    connectivity test, and reconnect);
 * 5. Local profile switcher (`android` full engine vs `android-client` lean mode).
 *
 * @module @dsh-instant/dsh-android-remote-hosts/client
 */

window.__ModuleLoader__.load({
  id: '@dsh-instant/dsh-android-remote-hosts',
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

    function RemoteHostsIcon() {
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
        h('rect', { x: 2, y: 3, width: 20, height: 7, rx: 2 }),
        h('rect', { x: 2, y: 14, width: 20, height: 7, rx: 2 }),
        h('circle', { cx: 6, cy: 6.5, r: 1 }),
        h('circle', { cx: 6, cy: 17.5, r: 1 }),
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
      subtitle: { margin: 0, fontSize: 12, opacity: 0.72, lineHeight: 1.45 },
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
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: 84,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--border, #cfd4da)',
        background: 'transparent',
        color: 'inherit',
        fontFamily: 'ui-monospace, monospace',
        fontSize: 12,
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
        padding: '6px 10px',
        borderRadius: 8,
        border: '1px solid #d93025',
        background: 'transparent',
        color: '#d93025',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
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
      tabs: {
        display: 'grid',
        gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
        gap: 6,
      },
    };

    function statusColor(state) {
      if (state === 'connected') return '#1e8e3e';
      if (state === 'connecting' || state === 'reconnecting') return '#e37400';
      if (state === 'error') return '#d93025';
      return '#9aa0a6';
    }

    function RemoteHostsPanel() {
      const [state, setState] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [tab, setTab] = React.useState('qr');

      // Direct / Pairing form
      const [directUrl, setDirectUrl] = React.useState('');
      const [directName, setDirectName] = React.useState('');
      const [pairUrl, setPairUrl] = React.useState('');
      const [pairName, setPairName] = React.useState('');

      // SSH tunnel form
      const [sshName, setSshName] = React.useState('');
      const [sshHost, setSshHost] = React.useState('');
      const [sshPort, setSshPort] = React.useState('22');
      const [sshUser, setSshUser] = React.useState('');
      const [remotePort, setRemotePort] = React.useState('3080');
      const [localPort, setLocalPort] = React.useState('');
      const [authMode, setAuthMode] = React.useState('keystore');
      const [identityRef, setIdentityRef] = React.useState('');
      const [importPem, setImportPem] = React.useState('');
      const [importLabel, setImportLabel] = React.useState('');
      const [sshPassword, setSshPassword] = React.useState('');
      const [sshPassphrase, setSshPassphrase] = React.useState('');

      const refresh = React.useCallback(async () => {
        setLoading(true);
        try {
          const data = await apiGet('/remote-hosts/state');
          setState(data);
          if (!identityRef && data.sshKeys && data.sshKeys.length > 0) {
            setIdentityRef(data.sshKeys[0].identityRef);
          }
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setLoading(false);
        }
      }, [identityRef]);

      React.useEffect(() => {
        refresh();
      }, [refresh]);

      const runAction = async (label, fn) => {
        setBusy(label);
        setError('');
        setNotice('');
        try {
          await fn();
          await refresh();
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setBusy('');
        }
      };

      const handleScanQr = () =>
        runAction('scan', async () => {
          const res = await apiPost('/remote-hosts/scan-qr', {
            prompt: '对准电脑端 dsh web 的远程连接二维码',
          });
          setNotice(`已连接 ${res.host.name} (${res.host.origin})`);
        });

      const handleAddDirect = (e) => {
        e.preventDefault();
        return runAction('add-direct', async () => {
          const res = await apiPost('/remote-hosts/add', {
            transportType: 'direct',
            rawUrl: directUrl,
            name: directName,
            switchImmediately: true,
          });
          setDirectUrl('');
          setDirectName('');
          setNotice(`已添加直连主机 ${res.host.name}`);
        });
      };

      const handlePair = (e) => {
        e.preventDefault();
        return runAction('pair', async () => {
          const res = await apiPost('/remote-hosts/add', {
            transportType: 'direct',
            rawUrl: pairUrl,
            name: pairName,
            switchImmediately: true,
          });
          setPairUrl('');
          setPairName('');
          setNotice(`正在打开 ${res.host.origin} 的设备配对页面，请在电脑端批准`);
        });
      };

      const buildSshPayload = () => ({
        transportType: 'ssh-tunnel',
        name: sshName || undefined,
        sshHost: sshHost.trim(),
        sshPort: Number(sshPort) || 22,
        sshUser: sshUser.trim(),
        remotePort: Number(remotePort) || 3080,
        localPort: localPort.trim() ? Number(localPort) : undefined,
        identityRef: authMode === 'keystore' ? identityRef || undefined : undefined,
        importPrivateKeyPem: authMode === 'import' ? importPem : undefined,
        importKeyLabel: authMode === 'import' ? importLabel || `${sshUser}@${sshHost}` : undefined,
        passphrase: sshPassphrase || undefined,
        password: authMode === 'password' ? sshPassword : undefined,
      });

      const handleTestSsh = () =>
        runAction('test-ssh', async () => {
          const payload = buildSshPayload();
          const res = await apiPost('/remote-hosts/test-ssh', {
            sshHost: payload.sshHost,
            sshPort: payload.sshPort,
            sshUser: payload.sshUser,
            remotePort: payload.remotePort,
            identityRef: payload.identityRef,
            privateKeyPem: payload.importPrivateKeyPem,
            passphrase: payload.passphrase,
            password: payload.password,
          });
          if (res.ok) {
            setNotice(`SSH 连通且远端 127.0.0.1:${payload.remotePort} 可达（${res.latencyMs}ms）`);
          } else {
            throw new Error(res.message || 'SSH 连通性检查失败');
          }
        });

      const handleAddSsh = (e) => {
        e.preventDefault();
        return runAction('add-ssh', async () => {
          const res = await apiPost('/remote-hosts/add', {
            ...buildSshPayload(),
            switchImmediately: true,
          });
          setImportPem('');
          setSshPassword('');
          setSshPassphrase('');
          setNotice(
            `SSH 隧道 ${res.host.name} 已启动（隔离地址 ${res.host.loopbackIp}）`,
          );
        });
      };

      const sessionMap = new Map();
      if (state && Array.isArray(state.activeSessions)) {
        for (const s of state.activeSessions) sessionMap.set(s.hostId, s);
      }

      const hosts = (state && state.hosts) || [];
      const sshKeys = (state && state.sshKeys) || [];
      const profileMode = (state && state.profileMode) || 'android';

      return h(
        'section',
        { style: styles.root },
        h(
          'div',
          { style: styles.row },
          h(
            'div',
            null,
            h('h2', { style: styles.title }, '远程主机'),
            h(
              'p',
              { style: styles.subtitle },
              '直连远端原版 dsh web（无需安装插件），或通过独立 127.0.1.x 回环 IP 建立 SSH 隧道。',
            ),
          ),
          h(
            'button',
            { type: 'button', style: styles.btnSecondary, onClick: refresh, disabled: loading || busy !== '' },
            loading ? '刷新中…' : '刷新',
          ),
        ),

        error ? h('div', { style: styles.bannerError }, error) : null,
        notice ? h('div', { style: styles.bannerInfo }, notice) : null,

        // Existing hosts list
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.row },
            h('strong', null, `已保存主机（${hosts.length}）`),
            h(
              'button',
              {
                type: 'button',
                style: styles.btnSecondary,
                disabled: busy !== '',
                onClick: () => runAction('switch-local', () => apiPost('/remote-hosts/switch', { hostId: 'local' })),
              },
              '切回本机引擎',
            ),
          ),
          hosts.length === 0
            ? h('p', { style: styles.subtitle }, '暂无远程主机，可在下方扫码、粘贴链接、配对或配置 SSH 隧道。')
            : hosts.map((host) => {
                const session = sessionMap.get(host.id);
                const isTunnel = host.transportType === 'ssh-tunnel';
                return h(
                  'div',
                  {
                    key: host.id,
                    style: {
                      border: '1px solid var(--border, #e2e5e9)',
                      borderRadius: 10,
                      padding: 10,
                      display: 'grid',
                      gap: 6,
                    },
                  },
                  h(
                    'div',
                    { style: styles.row },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                      h('span', {
                        style: {
                          width: 8,
                          height: 8,
                          borderRadius: 99,
                          background: statusColor(session ? session.state : host.transportType === 'direct' ? 'connected' : 'disconnected'),
                          display: 'inline-block',
                        },
                      }),
                      h('strong', null, host.name),
                      h('span', { style: styles.badge }, host.transportType),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: styles.btnPrimary,
                          disabled: busy !== '',
                          onClick: () =>
                            runAction(`switch-${host.id}`, () =>
                              apiPost('/remote-hosts/switch', { hostId: host.id }),
                            ),
                        },
                        '连接',
                      ),
                      isTunnel
                        ? h(
                            'button',
                            {
                              type: 'button',
                              style: styles.btnSecondary,
                              disabled: busy !== '',
                              onClick: () =>
                                runAction(`reconnect-${host.id}`, () =>
                                  apiPost('/remote-hosts/reconnect', { hostId: host.id }),
                                ),
                            },
                            '重连',
                          )
                        : null,
                      h(
                        'button',
                        {
                          type: 'button',
                          style: styles.btnDanger,
                          disabled: busy !== '',
                          onClick: () =>
                            runAction(`rm-${host.id}`, () =>
                              apiPost('/remote-hosts/remove', { hostId: host.id }),
                            ),
                        },
                        '删除',
                      ),
                    ),
                  ),
                  h(
                    'div',
                    { style: { ...styles.mono, opacity: 0.78 } },
                    isTunnel
                      ? `隔离回环: ${host.loopbackIp}${session ? ` (${session.origin})` : ''} · SSH: ${host.transport.sshUser}@${host.transport.sshHost}:${host.transport.sshPort} → 127.0.0.1:${host.transport.remotePort}`
                      : host.origin || '',
                  ),
                );
              }),
        ),

        // Add Host Wizard
        h(
          'div',
          { style: styles.card },
          h('strong', null, '添加远程主机'),
          h(
            'div',
            { style: styles.tabs },
            [
              ['qr', '扫一扫'],
              ['direct', '粘贴链接'],
              ['pair', '设备配对'],
              ['ssh', 'SSH 隧道'],
            ].map(([id, label]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  onClick: () => setTab(id),
                  style: tab === id ? styles.btnPrimary : styles.btnSecondary,
                },
                label,
              ),
            ),
          ),

          tab === 'qr'
            ? h(
                'div',
                { style: { display: 'grid', gap: 10 } },
                h(
                  'p',
                  { style: styles.subtitle },
                  '在电脑端 dsh web 打开 Settings → Remote connection 生成一次性二维码，扫描后将直接交换登录态，凭据片段绝不落盘。',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnPrimary,
                    disabled: busy !== '',
                    onClick: handleScanQr,
                  },
                  busy === 'scan' ? '正在打开相机…' : '扫描 QR 登录码',
                ),
              )
            : null,

          tab === 'direct'
            ? h(
                'form',
                { onSubmit: handleAddDirect, style: { display: 'grid', gap: 8 } },
                h(
                  'p',
                  { style: styles.subtitle },
                  '输入 http(s):// 地址，或粘贴电脑端复制的 ?token= / ?login=qr# 一次性登录链接（仅保存干净 origin，不保存凭据）。',
                ),
                h('input', {
                  type: 'url',
                  required: true,
                  placeholder: 'http://192.168.1.20:3080 或带 ?token= 的登录链接',
                  value: directUrl,
                  onChange: (e) => setDirectUrl(e.target.value),
                  style: styles.input,
                }),
                h('input', {
                  type: 'text',
                  placeholder: '主机名称（可选）',
                  value: directName,
                  onChange: (e) => setDirectName(e.target.value),
                  style: styles.input,
                }),
                h(
                  'button',
                  { type: 'submit', style: styles.btnPrimary, disabled: busy !== '' },
                  busy === 'add-direct' ? '连接中…' : '保存并直连',
                ),
              )
            : null,

          tab === 'pair'
            ? h(
                'form',
                { onSubmit: handlePair, style: { display: 'grid', gap: 8 } },
                h(
                  'p',
                  { style: styles.subtitle },
                  '输入远端干净地址，直接进入上游匿名设备配对页，随后在电脑端 Settings → Remote connection 点击批准即可。',
                ),
                h('input', {
                  type: 'url',
                  required: true,
                  placeholder: 'http://192.168.1.20:3080',
                  value: pairUrl,
                  onChange: (e) => setPairUrl(e.target.value),
                  style: styles.input,
                }),
                h('input', {
                  type: 'text',
                  placeholder: '主机名称（可选）',
                  value: pairName,
                  onChange: (e) => setPairName(e.target.value),
                  style: styles.input,
                }),
                h(
                  'button',
                  { type: 'submit', style: styles.btnPrimary, disabled: busy !== '' },
                  busy === 'pair' ? '正在打开…' : '前往设备配对',
                ),
              )
            : null,

          tab === 'ssh'
            ? h(
                'form',
                { onSubmit: handleAddSsh, style: { display: 'grid', gap: 8 } },
                h(
                  'p',
                  { style: styles.subtitle },
                  '为每台 SSH 隧道主机分配独立 127.0.1.x 回环地址隔离 Cookie；远端仅监听回环时，打开后使用 Token 链接或设备配对登录。',
                ),
                h('input', {
                  type: 'text',
                  placeholder: '主机名称（可选，如 办公室台式机）',
                  value: sshName,
                  onChange: (e) => setSshName(e.target.value),
                  style: styles.input,
                }),
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 } },
                  h('input', {
                    type: 'text',
                    required: true,
                    placeholder: 'SSH 主机 / IP',
                    value: sshHost,
                    onChange: (e) => setSshHost(e.target.value),
                    style: styles.input,
                  }),
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 65535,
                    placeholder: 'SSH 端口 (22)',
                    value: sshPort,
                    onChange: (e) => setSshPort(e.target.value),
                    style: styles.input,
                  }),
                ),
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 } },
                  h('input', {
                    type: 'text',
                    required: true,
                    placeholder: 'SSH 用户名',
                    value: sshUser,
                    onChange: (e) => setSshUser(e.target.value),
                    style: styles.input,
                  }),
                  h('input', {
                    type: 'number',
                    min: 1024,
                    max: 65535,
                    placeholder: '远端端口 (3080)',
                    value: remotePort,
                    onChange: (e) => setRemotePort(e.target.value),
                    style: styles.input,
                  }),
                  h('input', {
                    type: 'number',
                    min: 1024,
                    max: 65535,
                    placeholder: '固定本地端口(可选)',
                    value: localPort,
                    onChange: (e) => setLocalPort(e.target.value),
                    style: styles.input,
                  }),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  [
                    ['keystore', 'Keystore 私钥'],
                    ['import', '导入新私钥'],
                    ['password', '临时密码'],
                  ].map(([mode, label]) =>
                    h(
                      'button',
                      {
                        key: mode,
                        type: 'button',
                        onClick: () => setAuthMode(mode),
                        style: authMode === mode ? styles.btnPrimary : styles.btnSecondary,
                      },
                      label,
                    ),
                  ),
                ),
                authMode === 'keystore'
                  ? h(
                      'select',
                      {
                        value: identityRef,
                        onChange: (e) => setIdentityRef(e.target.value),
                        style: styles.input,
                      },
                      sshKeys.length === 0
                        ? h('option', { value: '' }, '暂无已托管私钥，请先选择“导入新私钥”')
                        : sshKeys.map((k) =>
                            h('option', { key: k.identityRef, value: k.identityRef }, `${k.label} (${k.fingerprint})`),
                          ),
                    )
                  : null,
                authMode === 'import'
                  ? h(
                      'div',
                      { style: { display: 'grid', gap: 8 } },
                      h('input', {
                        type: 'text',
                        placeholder: '私钥别名（如 workstation-ed25519）',
                        value: importLabel,
                        onChange: (e) => setImportLabel(e.target.value),
                        style: styles.input,
                      }),
                      h('textarea', {
                        placeholder: '粘贴 OpenSSH / PEM 私钥（将使用 Android Keystore 加密托管，绝不写入 hosts.json）',
                        value: importPem,
                        onChange: (e) => setImportPem(e.target.value),
                        style: styles.textarea,
                      }),
                    )
                  : null,
                authMode === 'password'
                  ? h('input', {
                      type: 'password',
                      placeholder: 'SSH 密码（仅内存本次使用，绝不落盘）',
                      value: sshPassword,
                      onChange: (e) => setSshPassword(e.target.value),
                      style: styles.input,
                    })
                  : h('input', {
                      type: 'password',
                      placeholder: '私钥口令（如私钥已加密，仅内存使用）',
                      value: sshPassphrase,
                      onChange: (e) => setSshPassphrase(e.target.value),
                      style: styles.input,
                    }),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      style: styles.btnSecondary,
                      disabled: busy !== '' || !sshHost || !sshUser,
                      onClick: handleTestSsh,
                    },
                    busy === 'test-ssh' ? '测试中…' : '测试连通性',
                  ),
                  h(
                    'button',
                    {
                      type: 'submit',
                      style: styles.btnPrimary,
                      disabled: busy !== '',
                    },
                    busy === 'add-ssh' ? '启动隧道中…' : '保存并启动隧道',
                  ),
                ),
              )
            : null,
        ),

        // Profile mode card (`android` vs `android-client`)
        h(
          'div',
          { style: styles.card },
          h('strong', null, '本地引擎运行模式'),
          h(
            'p',
            { style: styles.subtitle },
            profileMode === 'android-client'
              ? '当前为精简客户端模式（android-client）：未加载 Agent 循环、工具集与 SQLite 检索，内存占用更低，支持 SSH 隧道与传输插件安装。'
              : '当前为完整本机模式（android）：支持本地 Agent 运行与远程主机管理。',
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                style: profileMode === 'android' ? styles.btnPrimary : styles.btnSecondary,
                disabled: busy !== '' || profileMode === 'android',
                onClick: () =>
                  runAction('profile-full', () =>
                    apiPost('/remote-hosts/profile-mode', { profileMode: 'android' }),
                  ),
              },
              '完整模式 (android)',
            ),
            h(
              'button',
              {
                type: 'button',
                style: profileMode === 'android-client' ? styles.btnPrimary : styles.btnSecondary,
                disabled: busy !== '' || profileMode === 'android-client',
                onClick: () =>
                  runAction('profile-client', () =>
                    apiPost('/remote-hosts/profile-mode', { profileMode: 'android-client' }),
                  ),
              },
              '精简远程模式 (android-client)',
            ),
          ),
          state && state.transportKinds
            ? h(
                'p',
                { style: { ...styles.subtitle, ...styles.mono } },
                `已注册传输协议: ${state.transportKinds.join(', ')}`,
              )
            : null,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.register({ name: 'main', key: 'dsh-android-remote-hosts' }, RemoteHostsPanel);
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'dsh-android-remote-hosts',
              order: 45,
              label: '远程主机',
            },
            RemoteHostsIcon,
          ),
        );
      },
    };
  },
});
