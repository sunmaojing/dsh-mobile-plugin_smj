// Cloudflare 隧道的管理与状态：国际线路那一页与「连接状态」卡里的管理弹窗共用这一份。
// 等待端口时把局域网端口的真实错误带出来，免得用户以为这条隧道自己坏了。
// 2026-11-28：命名隧道配置栏挪到 ConnectionCard 外层（Cloudflare 固定隧道），这里只留状态行与开关。
/**
 * Cloudflare 兜底隧道的面板内容（不含窗口外壳）。
 *
 * 两处消费：`CloudflareDialog`（连接状态卡那行的「管理」）与国际线路页（网络配置 →
 * 国际入口）。同一份实现，免得两个入口各写一套状态判断、说的还不是同一件事。
 *
 * 读数来自上层每 3 秒刷新的 `status.cloudflare`；switch 的回包只插一拍即时值，
 * 下一轮仍以宿主为准。
 *
 * 命名隧道（自定义域名）配置栏已挪到连接卡外层（`ConnectionCard` 的 CloudflareNamedTunnelSection），
 * 这里只保留状态行与开关。
 */
import { Switch } from '@appica/ui-react/switch'
import { useEffect, useState } from 'react'

import { errorText, type CloudflareStatus, type ConfigPatch, type StatusView } from '../lib/api.ts'
import { t } from '../lib/i18n/index.ts'
import { InfoRow, ToneValue } from './InfoRow.tsx'

type Props = {
  /** 宿主当前状态：Cloudflare 那一格从这里读（老宿主没有就是 null）。 */
  status: StatusView
  /** 持久化用户明确切换的快速兜底偏好。 */
  saveConfig: (patch: ConfigPatch) => Promise<void> | void
  /** 保存后通知外层刷新状态。 */
  onChanged?: () => void
}

function cloudflareRouteMode(cf: CloudflareStatus | null): NonNullable<CloudflareStatus['mode']> {
  if (cf?.runningMode) return cf.runningMode
  if (cf?.namedEnabled !== undefined) return cf.namedEnabled ? 'named' : 'quick'
  return cf?.mode || 'quick'
}

export function CloudflarePanel({ status, saveConfig, onChanged }: Props) {
  /** 一次 start/stop 请求在飞：开关期间禁用，防止连点。 */
  const [busy, setBusy] = useState(false)
  /** 最近一次 start/stop 失败的原因（网络错误或回包里的 message）；成功或下一次操作前清空。 */
  const [error, setError] = useState('')
  /** start/stop 回包里的即时状态：先照它渲染，下一轮宿主轮询会用 `status.cloudflare` 覆盖回真值。 */
  const [live, setLive] = useState<CloudflareStatus | null>(null)

  // 宿主每 3 秒换一次 status，跟着它刷新；本窗回包只是插一拍即时值。
  useEffect(() => {
    setLive(status.cloudflare ?? null)
  }, [status.cloudflare])

  /** 当前状态：回包优先，其次宿主轮询回来的那一格；老宿主没有就是 null。 */
  const cf = live ?? status.cloudflare ?? null
  /** 开关状态代表快速兜底的独立偏好；老宿主回退到旧 enabled 字段。 */
  const cfOn = !!cf && (cf.fallbackEnabled ?? cf.enabled)
  const quickActive = !!cf && cloudflareRouteMode(cf) === 'quick'
  const quickRunning = quickActive && cf.running
  const quickStarting = quickActive && (cf.starting || cf.retrying || cf.waitingForPort)
  /** 状态行只描述快速隧道本身，不把固定隧道进程误显示成兜底已运行。 */
  const tone: 'ok' | 'warn' | 'error' | 'off' = !cf || !cf.available
    ? 'off'
    : cf.error && quickActive
      ? 'error'
      : quickRunning
        ? 'ok'
        : quickStarting
          ? 'warn'
          : 'off'
  const text = !cf || !cf.available
    ? t('panel.cloudflare.unavailable')
    : cf.error && quickActive
      ? t('panel.cloudflare.error')
      : quickRunning
        ? t('panel.cloudflare.running')
        : quickStarting
          ? cf.starting ? t('panel.cloudflare.starting') : cf.retrying ? t('panel.cloudflare.retrying') : t('panel.cloudflare.waitingForPort')
          : cfOn ? t('panel.cloudflare.available') : t('panel.cloudflare.disabled')
  const detail = quickRunning && cf.url ? `${t('panel.cloudflare.url')}: ${cf.url}` : cf?.error && quickActive ? cf.error
    : quickStarting && cf?.waitingForPort && status.lan?.error ? status.lan.error : undefined
  /** 请求在飞、或 cloudflared 未安装时开关不可点。 */
  const disabled = busy || cf?.available === false

  /** 快速兜底开关只写独立偏好；生命周期由宿主按线路条件协调。 */
  async function toggle(next: boolean) {
    if (busy || cf?.available === false) return
    setBusy(true)
    setError('')
    try {
      await saveConfig({ cloudflareFallbackEnabled: next })
      setLive(cf ? { ...cf, fallbackEnabled: next } : null)
      onChanged?.()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1">
      {error ? <p className="text-xs text-error">{error}</p> : null}

      <InfoRow label={t('panel.cloudflare.state')}>
        <ToneValue tone={tone} text={text} detail={detail} />
      </InfoRow>

      <label className="flex items-center justify-between gap-4 border-b border-border-muted py-2">
        <span className="text-sm text-foreground-muted">{t('panel.cloudflare.title')}</span>
        <Switch
          size="md"
          checked={cfOn}
          disabled={disabled}
          onCheckedChange={(next) => void toggle(next)}
          aria-label={t('panel.cloudflare.title')}
        />
      </label>
    </div>
  )
}
