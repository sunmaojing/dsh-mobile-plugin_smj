// Cloudflare 隧道的管理与状态：国际线路那一页与「连接状态」卡里的管理弹窗共用这一份。
// 等待端口时把局域网端口的真实错误带出来，免得用户以为这条隧道自己坏了。
/**
 * Cloudflare 兜底隧道的面板内容（不含窗口外壳）。
 *
 * 两处消费：`CloudflareDialog`（连接状态卡那行的「管理」）与国际线路页（网络配置 →
 * 国际入口）。同一份实现，免得两个入口各写一套状态判断、说的还不是同一件事。
 *
 * 读数来自上层每 3 秒刷新的 `status.cloudflare`；switch 的回包只插一拍即时值，
 * 下一轮仍以宿主为准。
 *
 * 命名隧道（自定义域名）配置栏：模式切换 + 隧道 ID / 自定义域名 / 凭证文件路径三项，
 * 保存走 `saveConfig`（/api/relay/config）落盘；宿主在状态里回显 mode/tunnelId/hostname/
 * credentialFile，这里据此回填，保存成功后刷新一次。
 */
import { Button } from '@appica/ui-react/button'
import { Field, FieldLabel } from '@appica/ui-react/field'
import { Input } from '@appica/ui-react/input'
import { Switch } from '@appica/ui-react/switch'
import { useEffect, useState } from 'react'

import { cloudflareStart, cloudflareStop, errorText, type CloudflareStatus, type ConfigPatch, type StatusView } from '../lib/api.ts'
import { t } from '../lib/i18n/index.ts'
import { InfoRow, ToneValue } from './InfoRow.tsx'

type Props = {
  /** 宿主当前状态：Cloudflare 那一格从这里读（老宿主没有就是 null）。 */
  status: StatusView
  /** 动作之后通知外层刷新一次 `/api/relay/status`（连接卡那行也跟着变）。 */
  onChanged?: () => void
  /** 保存命名隧道配置（/api/relay/config）；未传时隐藏配置栏（老宿主 / 只读场景）。 */
  saveConfig?: (patch: ConfigPatch) => Promise<void> | void
}

export function CloudflarePanel({ status, onChanged, saveConfig }: Props) {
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
  /** 开关认「在跑或正在起来」为开：点开后即便还在 starting 也照开显示。 */
  const cfOn = !!cf && (cf.running || cf.starting || cf.retrying || cf.waitingForPort)
  /** 状态行的点色：不可用 / 出错 / 运行中 / 起来中 / 可用待开。 */
  const tone: 'ok' | 'warn' | 'error' | 'off' = !cf || !cf.available
    ? 'off'
    : cf.error
      ? 'error'
      : cf.running
        ? 'ok'
        : cf.starting || cf.retrying || cf.waitingForPort
          ? 'warn'
          : 'off'
  /** 状态行的文案：与 tone 同一条判定链，保证点色与文字永远说的是同一件事。 */
  const text = !cf || !cf.available
    ? t('panel.cloudflare.unavailable')
    : cf.error
      ? t('panel.cloudflare.error')
      : cf.running
        ? t('panel.cloudflare.running')
        : cf.starting
          ? t('panel.cloudflare.starting')
          : cf.retrying
            ? t('panel.cloudflare.retrying')
            : cf.waitingForPort
              ? t('panel.cloudflare.waitingForPort')
              : t('panel.cloudflare.available')
  /** 状态行的细节：运行中给当前地址，出错给原因，等端口时给局域网那头的真实原因；其余不留。 */
  const detail = cf?.running && cf.url ? `${t('panel.cloudflare.url')}: ${cf.url}` : cf?.error ? cf.error
    : cf?.waitingForPort && status.lan?.error ? status.lan.error : undefined
  /** 请求在飞、或 cloudflared 未安装时开关不可点。 */
  const disabled = busy || cf?.available === false

  /** 开 / 关 Cloudflare 兜底隧道：开→start、关→stop；失败只在这里显示原因，不动其它状态。 */
  async function toggle(next: boolean) {
    if (busy || cf?.available === false) return
    setBusy(true)
    setError('')
    try {
      const reply = next ? await cloudflareStart() : await cloudflareStop()
      if (reply.ok === false) {
        setError(reply.error?.message || t('panel.cloudflare.error'))
        return
      }
      setLive({
        available: reply.available ?? true,
        enabled: reply.enabled ?? next,
        running: reply.running ?? next,
        url: reply.url ?? '',
        error: '',
        startedAt: reply.startedAt ?? 0,
        starting: reply.starting ?? false,
        retrying: reply.retrying ?? false,
        waitingForPort: reply.waitingForPort ?? false,
        mode: reply.mode ?? (cf?.mode ?? 'quick'),
        tunnelId: reply.tunnelId ?? cf?.tunnelId ?? '',
        hostname: reply.hostname ?? cf?.hostname ?? '',
        credentialFile: reply.credentialFile ?? cf?.credentialFile ?? '',
        configError: reply.configError ?? cf?.configError ?? '',
      })
      onChanged?.()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  // ── 命名隧道配置栏（自定义域名）───────────────────────────────────────────────
  // 只在宿主提供 saveConfig（新宿主）时显示：老宿主没有这条通道，硬填也不落盘。
  const hasNamedUi = typeof saveConfig === 'function'
  /** 配置栏自身的保存请求在飞。 */
  const [namedBusy, setNamedBusy] = useState(false)
  /** 配置栏的保存反馈（成功 / 失败一句）。 */
  const [namedNote, setNamedNote] = useState<{ ok: boolean; text: string } | null>(null)
  // 表单草稿：开窗时从宿主回显；status 每 3 秒换一次，但用户正在敲的字不能被轮询盖掉，
  // 所以只在值从宿主来时刷新一次（见下方 effect）。
  const [namedMode, setNamedMode] = useState<'quick' | 'named'>(cf?.mode ?? 'quick')
  const [namedId, setNamedId] = useState(cf?.tunnelId ?? '')
  const [namedHost, setNamedHost] = useState(cf?.hostname ?? '')
  const [namedCred, setNamedCred] = useState(cf?.credentialFile ?? '')

  // 宿主状态变化时同步一次草稿（status 引用每轮都换，拿它当依赖即可）；
  // 但保存中不盖，免得把用户刚敲的字冲掉。
  useEffect(() => {
    if (namedBusy) return
    setNamedMode(cf?.mode ?? 'quick')
    setNamedId(cf?.tunnelId ?? '')
    setNamedHost(cf?.hostname ?? '')
    setNamedCred(cf?.credentialFile ?? '')
  }, [status.cloudflare]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 保存命名隧道配置：只在三项齐全（或切回 quick）时允许；空串 = 清掉对应字段。 */
  async function saveNamed() {
    if (namedBusy || !saveConfig) return
    setNamedBusy(true)
    setNamedNote(null)
    try {
      const patch: ConfigPatch = {
        cloudflareTunnelMode: namedMode,
        cloudflareTunnelId: namedId.trim(),
        cloudflareHostname: namedHost.trim().replace(/\/+$/, ''),
        cloudflareCredentialFile: namedCred.trim(),
      }
      await saveConfig(patch)
      setNamedNote({ ok: true, text: t('panel.cloudflare.namedSaved') })
      onChanged?.()
    } catch (err) {
      setNamedNote({ ok: false, text: t('panel.cloudflare.applyFailed', { message: errorText(err) }) })
    } finally {
      setNamedBusy(false)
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

      {hasNamedUi ? (
        <div className="flex flex-col gap-3 border-t border-border-muted pt-3">
          <span className="text-sm font-medium text-foreground-strong">{t('panel.cloudflare.mode')}</span>
          <Field>
            <FieldLabel htmlFor="cloudflare-mode">{t('panel.cloudflare.mode')}</FieldLabel>
            <select
              id="cloudflare-mode"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
              value={namedMode}
              disabled={namedBusy}
              onChange={(event) => setNamedMode(event.target.value === 'named' ? 'named' : 'quick')}
            >
              <option value="quick">{t('panel.cloudflare.modeQuick')}</option>
              <option value="named">{t('panel.cloudflare.modeNamed')}</option>
            </select>
          </Field>

          {namedMode === 'named' ? (
            <>
              <p className="text-xs leading-5 text-foreground-muted">{t('panel.cloudflare.namedHint')}</p>
              <Field>
                <FieldLabel htmlFor="cloudflare-tunnel-id">{t('panel.cloudflare.tunnelId')}</FieldLabel>
                <Input
                  inputProps={{ id: 'cloudflare-tunnel-id', className: 'font-mono' }}
                  value={namedId}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  disabled={namedBusy}
                  onChange={(event) => setNamedId(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cloudflare-hostname">{t('panel.cloudflare.hostname')}</FieldLabel>
                <Input
                  inputProps={{ id: 'cloudflare-hostname', className: 'font-mono' }}
                  value={namedHost}
                  placeholder="tunnel.example.com"
                  disabled={namedBusy}
                  onChange={(event) => setNamedHost(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cloudflare-credential-file">{t('panel.cloudflare.credentialFile')}</FieldLabel>
                <Input
                  inputProps={{ id: 'cloudflare-credential-file', className: 'font-mono' }}
                  value={namedCred}
                  placeholder="C:\Users\me\.cloudflared\xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.json"
                  disabled={namedBusy}
                  onChange={(event) => setNamedCred(event.target.value)}
                />
              </Field>
            </>
          ) : null}

          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" disabled={namedBusy} onClick={() => void saveNamed()}>
              {namedBusy ? t('panel.cloudflare.saving') : t('panel.cloudflare.saveNamed')}
            </Button>
            {namedNote ? (
              <span className={`text-xs ${namedNote.ok ? 'text-success' : 'text-error'}`}>{namedNote.text}</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
