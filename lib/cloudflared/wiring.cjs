// 2026-11-25：自动兜底只在「需要绕开且没有可用公网线路」时启用；先备份再收起手填直连地址，停掉后原样还原。
// Cloudflare 兜底隧道接线：runner 创建、地址回报（写独立字段 cloudflareUrl）、过期地址撤回、自动启动与启停包装。
'use strict';

/**
 * 把 Cloudflare 兜底隧道挂进装配层：本地拉起 cloudflared 快速隧道，把拿到的 https 地址
 * 写进**独立字段** `cloudflareUrl`（它是一条独立线路，上报时走自己的 `kind:'cf'`）。
 *
 * 单独一个文件是因为装配层有行数上限（`test/assembly-layer.test.cjs` 钉着）——那些上限是
 * 「实现不许搬回装配层」。进程生命周期、banner 解析在 `runner.cjs`，二进制获取在
 * `provision.cjs`，这里只做挂载与那几处装配动作。
 *
 * 自动兜底（注入 `signals` / `hasUsableRoute` 时）只在回环判据说要绕开、而此刻没有别的公网
 * 线路时起作用；已有线路不重复起第二条。绕开期间用户手填的直连地址先原样备份再收起 ——
 * 它们指向的正是被遮蔽的入口，不收起会让手机继续拨过去；兜底一停就按备份还原，不静默吞掉。
 * 地址仍只写 `cloudflareUrl`，不并进用户的手填格。停用只停 runner，不回写其它线路。
 *
 * 那条地址是「此刻真连得上」的声明，不是「这条隧道以前有过地址」：只有 cloudflared 真连上
 * Cloudflare 边缘才写进去；停用、卸载、连不上放弃时立刻撤掉。留着一条死地址，总控会一直把它
 * 发给手机，手机拨过去就是 1033。
 */

const { createCloudflaredRunner, namedTunnelMissing } = require('./runner.cjs');

/** 兜底期间要收起的手填直连地址；顺序就是还原顺序。 */
const MANUAL_FIELDS = ['manualLanUrl', 'manualIpv6Url', 'manualIpv4Url', 'manualTcpUrl'];

/**
 * @param {object} options
 * @param {(label: string, fn: Function) => any} options.mount 装配层的兜底挂载
 * @param {(message: string, ...rest: any[]) => void} options.warn 告警出口
 * @param {object} options.state relay.json 那份内存状态（唯一真值）
 * @param {{ update: (patch: object) => Promise<any>, watch?: (fn: Function) => Function }} options.settings 配置仓
 * @param {() => number} options.portOf 本机落点端口（判据给出：绕开时是专属入口）
 * @param {() => object} [options.signals] 回环入口判据（ingress-guard.signalsOf 的结果）
 * @param {() => boolean} [options.hasUsableRoute] 此刻还有没有别的可用公网线路
 * @param {object} options.ctx 插件 ctx（只为 `ctx.effect` 与 `ctx.get`）
 * @param {string} options.name 插件名，用于 effect 标签
 * @returns {{ start: Function, stop: Function, status: Function, syncLocalPort: Function, reconcile: Function }}
 */
function mountCloudflare(options) {
  const { mount, warn, state, settings, portOf, ctx, name } = options;
  const signals = typeof options.signals === 'function' ? options.signals : null;
  const hasUsableRoute = typeof options.hasUsableRoute === 'function' ? options.hasUsableRoute : null;
  const hasGate = Boolean(signals && hasUsableRoute);
  // 外壳持有 runner 时沿用（换代不重启隧道）；缺省走本地。
  let host = null;
  try { host = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportCloudflare') || null : null } catch { host = null; }
  // 运行器创建本身万一抛错，也不能让插件加载失败：给一个「不可用但可查询原因」的降级壳。
  let runner;
  let legacyFallbackEnabled = true;
  const namedConfigured = () => state.cloudflareTunnelMode === 'named'
    && typeof state.cloudflareTunnelToken === 'string' && Boolean(state.cloudflareTunnelToken)
    && typeof state.cloudflareHostname === 'string' && Boolean(state.cloudflareHostname);
  const namedEnabled = () => state.cloudflareNamedEnabled === true;
  const fallbackEnabled = () => typeof state.cloudflareFallbackEnabled === 'boolean'
    ? state.cloudflareFallbackEnabled
    : legacyFallbackEnabled;
  const wantsNamed = () => namedEnabled() && namedConfigured();
  try {
    // 命名隧道配置从状态里实时读：用户改面板配置后，下次 start/重连自然带上。
    // 命名隧道开关独立于快速兜底的 disabled 标记；named 打开时优先使用固定域名。
    const namedTunnelOf = () => ({
      mode: wantsNamed() ? 'named' : 'quick',
      tunnelToken: typeof state.cloudflareTunnelToken === 'string' ? state.cloudflareTunnelToken : '',
      hostname: typeof state.cloudflareHostname === 'string' ? state.cloudflareHostname : '',
    });
    runner = host && host.runner ? host.runner : createCloudflaredRunner({ portOf, namedTunnel: namedTunnelOf });
    if (typeof runner.shouldAutoStart === 'function') legacyFallbackEnabled = runner.shouldAutoStart() !== false;
  } catch (error) {
    warn('Cloudflare 隧道运行器创建失败：%s', error && error.message ? error.message : error);
    const degraded = () => ({ available: false, running: false, pid: null, url: '', error: `Cloudflare 隧道初始化失败：${error && error.message ? error.message : error}`, startedAt: 0, starting: false, retrying: false, waitingForPort: false, enabled: false });
    return { start: async () => degraded(), stop: async () => degraded(), status: degraded, syncLocalPort: async () => degraded(), reconcile: async () => degraded() };
  }

  const readSignals = () => { try { return signals() || {} } catch { return {} } };
  const routeAvailable = () => { try { return hasUsableRoute() === true } catch { return false } };
  const shouldFallback = () => hasGate && readSignals().needsBypass === true && !routeAvailable();

  const emptyBackup = () => ({ manualLanUrl: '', manualIpv6Url: '', manualIpv4Url: '', manualTcpUrl: '' });
  const savedManual = () => {
    const raw = state.cloudflareFallbackBackup && typeof state.cloudflareFallbackBackup === 'object' ? state.cloudflareFallbackBackup : {};
    const out = emptyBackup();
    for (const key of MANUAL_FIELDS) out[key] = typeof raw[key] === 'string' ? raw[key] : '';
    return out;
  };
  const hasSavedManual = () => MANUAL_FIELDS.some(key => savedManual()[key]);

  /** 先存后收：`notify:false` 只落盘并改内存状态，不惊动正在跑的隧道与 sidecar。 */
  const rememberManual = async () => {
    if (hasSavedManual()) return;
    const saved = {};
    for (const key of MANUAL_FIELDS) saved[key] = typeof state[key] === 'string' ? state[key] : '';
    if (!MANUAL_FIELDS.some(key => saved[key])) return;
    try {
      await settings.update({ cloudflareFallbackBackup: saved }, { notify: false });
      const patch = emptyBackup();
      await settings.update(patch, { notify: false });
    } catch (error) {
      warn('备份手填直连地址失败：%s', error && error.message ? error.message : error);
    }
  };
  /** 兜底停掉就按备份原样还原；还原用默认 notify，让总控与手机立即拿到原来的线路。 */
  const restoreManual = async () => {
    if (!hasSavedManual()) return;
    const patch = { ...savedManual(), cloudflareFallbackBackup: emptyBackup() };
    try { await settings.update(patch); }
    catch (error) { warn('还原手填直连地址失败：%s', error && error.message ? error.message : error); }
  };

  const status = () => {
    const raw = runner.status();
    // token 是可直接接管隧道的凭据，绝不随 status 回显给面板/配对设备；
    // 只保留「已配置」布尔供输入框显示掩码，真实 token 仅在配置写入口出现。
    const { tunnelToken: _ignoredToken, ...current } = raw;
    const mode = state.cloudflareTunnelMode === 'named' ? 'named' : 'quick';
    const named = {
      mode,
      tunnelToken: typeof state.cloudflareTunnelToken === 'string' ? state.cloudflareTunnelToken : '',
      hostname: typeof state.cloudflareHostname === 'string' ? state.cloudflareHostname : '',
    };
    return {
      ...current,
      fallbackEnabled: fallbackEnabled(),
      namedEnabled: namedEnabled(),
      namedConfigured: state.cloudflareTunnelMode === 'named' && Boolean(named.tunnelToken && named.hostname),
      mode,
      tokenConfigured: Boolean(named.tunnelToken),
      tunnelId: mode === 'named' && current.tunnelId ? current.tunnelId : '',
      hostname: mode === 'named' ? named.hostname : '',
      configError: namedEnabled() && mode === 'named'
        ? namedTunnelMissing(named) || (current.mode === 'named' ? current.configError || '' : '')
        : '',
    };
  };
  let lastStartSignature = '';
  let manualStopSuppressed = false;
  let lifecycleQueue = Promise.resolve();
  const enqueueLifecycle = (operation) => {
    const result = lifecycleQueue.then(operation);
    lifecycleQueue = result.catch(() => {});
    return result;
  };
  const startSignature = () => JSON.stringify({
    mode: wantsNamed() ? 'named' : 'quick',
    namedEnabled: namedEnabled(),
    fallbackEnabled: fallbackEnabled(),
    token: wantsNamed() ? state.cloudflareTunnelToken : '',
    hostname: wantsNamed() ? state.cloudflareHostname : '',
    port: wantsNamed() ? 0 : portOf(),
  });
  const startRunner = async (force = false) => {
    const signature = startSignature();
    const before = runner.status();
    if (!force && lastStartSignature === signature && before.error && !before.running && !before.starting && !before.retrying) return before;
    lastStartSignature = signature;
    try { await runner.start(); }
    catch (error) { warn('启动 Cloudflare 隧道失败：%s', error && error.message ? error.message : error); }
    return runner.status();
  };
  /** 撤掉状态里那条已经连不上的地址；没写过就什么都不做。 */
  const clearAddress = async () => {
    if (typeof state.cloudflareUrl !== 'string' || !state.cloudflareUrl) return;
    try { await settings.update({ cloudflareUrl: '' }); }
    catch (error) { warn('撤掉 Cloudflare 地址失败：%s', error && error.message ? error.message : error); }
  };
  const stopRunner = async () => {
    try { await runner.stop(); }
    catch (error) { warn('停止 Cloudflare 隧道失败：%s', error && error.message ? error.message : error); }
    await clearAddress();
    await restoreManual();
    return runner.status();
  };
  const setFallbackEnabled = async (enabled) => {
    try {
      await settings.update({ cloudflareFallbackEnabled: enabled }, { notify: false });
      legacyFallbackEnabled = enabled;
    } catch (error) {
      warn('保存 Cloudflare 兜底开关失败：%s', error && error.message ? error.message : error);
    }
  };
  // These endpoints are imperative actions (onboarding also calls start); preferences are changed only by config.
  const start = () => enqueueLifecycle(async () => {
    manualStopSuppressed = false;
    if (!wantsNamed() && !fallbackEnabled()) return status();
    const now = status();
    if ((now.running || now.starting || now.retrying) && now.runningMode !== (wantsNamed() ? 'named' : 'quick')) await stopRunner();
    await startRunner(true);
    return status();
  });
  const stop = () => enqueueLifecycle(async () => {
    manualStopSuppressed = true;
    await stopRunner();
    return status();
  });
  // 端口变化也走同一条队列：否则「stopRunner → 清地址 → settings.watch → reconcile」与端口
  // 同步交叉，可能把刚切好的 named 又拉回 quick（与 reconcile 重入同一类竞态）。
  const syncLocalPort = () => enqueueLifecycle(() => (typeof runner.syncLocalPort === 'function' ? runner.syncLocalPort() : Promise.resolve(status())));

  /**
   * Named tunnel is a user-pinned route, so it starts independently of the quick-fallback switch.
   * Quick mode remains conditional on fallback being enabled and the existing route/bypass rules.
   */
  let fallbackOn = false;
  const reconcileOnce = async (initial = false) => {
    if (manualStopSuppressed && !initial) return status();
    const now = status();
    const active = now.running || now.starting || now.retrying;

    if (wantsNamed()) {
      if (typeof state.cloudflareFallbackEnabled !== 'boolean') {
        await setFallbackEnabled(legacyFallbackEnabled);
        if (typeof state.cloudflareFallbackEnabled !== 'boolean') return status();
      }
      if (active && now.runningMode !== 'named') await stopRunner();
      if (!status().running && !status().starting && !status().retrying) await startRunner();
      return status();
    }

    if (active && now.runningMode === 'named') {
      await stopRunner();
      if (fallbackEnabled() && (!hasGate || shouldFallback())) await startRunner();
      return status();
    }

    if (!fallbackEnabled()) {
      if (active && now.runningMode !== 'named') await stopRunner();
      return status();
    }

    if (shouldFallback()) {
      if (!fallbackOn) { await rememberManual(); fallbackOn = true; }
      const current = status();
      if (!current.running && !current.starting) await startRunner();
    } else if (fallbackOn) {
      fallbackOn = false;
      await stopRunner();
    } else if (initial && !routeAvailable() && fallbackEnabled()) {
      const current = status();
      if (!current.running && !current.starting) await startRunner();
    } else if (!initial) {
      await restoreManual();
    }
    return status();
  };
  const reconcile = (initial = false) => enqueueLifecycle(() => reconcileOnce(initial));

  // Address updates generated by stop/restore should not re-enter midway through a mode transition.
  const preferenceSignature = () => JSON.stringify([
    state.cloudflareFallbackEnabled, state.cloudflareNamedEnabled,
    state.cloudflareTunnelMode, state.cloudflareTunnelToken, state.cloudflareHostname,
  ]);
  let lastPreferenceSignature = preferenceSignature();

  // 地址回报：隧道拿到新 https 地址时写进独立字段 `cloudflareUrl`（不再写 `manualLanUrl`）。
  // settings.update 会经 settings.watch → applyServices → control.sync() 自动把新地址报给总控，
  // 总控那头从 `kind:'cf'` 这条线路上读，和用户手填的直连互不覆盖。
  mount('cloudflare 地址', () => ctx.effect(() => {
    if (typeof runner.setAddressGoneListener === 'function') runner.setAddressGoneListener(clearAddress);
    if (typeof runner.setAddressListener !== 'function') return () => {};
    runner.setAddressListener(async (address, isCurrent) => {
      if (!isCurrent() || state.cloudflareUrl === address) return;
      try { await settings.update({ cloudflareUrl: address }); }
      catch (error) { warn('把 Cloudflare 地址写回状态失败：%s', error && error.message ? error.message : error); }
    });
    return () => runner.setAddressListener(null);
  }, `${name}: cloudflare address`));
  // 上次运行留下的地址（relay.json 里那条）来自上一条隧道，这次进程还没连上之前它一定是死链：
  // 先撤掉，等这轮真连上边缘再由地址监听写回来。重启 DSH / 插件热重载都走这里。
  if (typeof state.cloudflareUrl === 'string' && state.cloudflareUrl && !status().running) void clearAddress();
  // 自动启动：注入了判据时按兜底条件起，没注入时沿用「用户没显式关掉就拉起」。
  // 卸载时杀进程并还原手填地址，但不写关闭标记，供下次恢复。
  if (!(host && host.runner)) {
    mount('cloudflare 隧道进程', () => ctx.effect(() => {
      void reconcile(true).catch(error => warn('自动判定 Cloudflare 启动状态失败：%s', error && error.message ? error.message : error));
      return () => { void runner.dispose(); void restoreManual(); };
    }, `${name}: cloudflare runner`));
  }
  // 配置与线路状态统一重判：named enable/config 变化切换固定线路；fallback 仍按回环与可用线路决定 quick。
  if (typeof settings.watch === 'function') {
    mount('cloudflare 线路判定', () => ctx.effect(() => settings.watch(() => {
      const nextPreferences = preferenceSignature();
      if (nextPreferences !== lastPreferenceSignature) {
        lastPreferenceSignature = nextPreferences;
        manualStopSuppressed = false;
      }
      void reconcile().catch(error => warn('重新判定 Cloudflare 线路失败：%s', error && error.message ? error.message : error));
    }), `${name}: cloudflare routes`));
  }

  return { start, stop, status, syncLocalPort, reconcile };
}

module.exports = { mountCloudflare };
