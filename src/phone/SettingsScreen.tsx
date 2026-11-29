import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { HEALTH_EVENT } from '../api/client'
import type { GoogleStatus, Health, LlmModelInfo, StatusLevel } from '../api/types'
import type { Lang, TFunc } from '../i18n'
import { LLM_MODELS, modelLabel } from '../store/llm'
import { QUICK_REPLY_MAX, type Settings, type Tone } from '../store/settings'
import type { PrefetchMode } from '../state/types'
import {
  Button,
  Field,
  ScreenHeader,
  Segmented,
  Sheet,
  TextArea,
} from './components'
import { clockTime, dayMonth } from './format'
import { CheckIcon } from './icons'

/**
 * T3 — everything the glasses cannot show (ux-webview.md §3).
 * One long screen, no Save button: the WebView can be suspended at any moment,
 * so every field is written on change. Status dots always carry a word next to
 * them — a red dot alone says nothing (POLISH.md #17).
 */

type Dialog = 'disconnect' | 'delete' | null

const STATUS_KEY: Record<StatusLevel, Parameters<TFunc>[0]> = {
  ok: 'phone.settings.statusOk',
  off: 'phone.settings.statusOff',
  error: 'phone.settings.statusError',
  demo: 'phone.settings.statusDemo',
}

export function SettingsScreen({
  t,
  settings,
  onChange,
  onDisconnect,
  onDelete,
}: {
  t: TFunc
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
  onDisconnect: () => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [health, setHealth] = useState<Health | null>(null)
  const [checking, setChecking] = useState(true)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState(false)

  // The key is never part of `Settings`: it would land in localStorage.
  const [llmKey, setLlmKey] = useState('')
  const [keyBusy, setKeyBusy] = useState(false)
  const [keyStatus, setKeyStatus] = useState<'saved' | 'demo' | null>(null)
  const [keyError, setKeyError] = useState(false)
  const [modelSheet, setModelSheet] = useState(false)
  // The list is the backend's (`GET /llm/models`); the static set is the
  // offline/demo fallback, not a second source of truth.
  const [models, setModels] = useState<LlmModelInfo[]>(() =>
    LLM_MODELS.map((model) => ({ id: model.id, label: model.label, vision: model.vision })),
  )

  // The Google grant lives on the backend: the phone keeps the status, never a
  // token. `null` is "not asked yet"; an error keeps the last known status.
  const [google, setGoogle] = useState<GoogleStatus | null>(null)
  const [googleBusy, setGoogleBusy] = useState(false)
  const [googleError, setGoogleError] = useState(false)
  const [googleUrl, setGoogleUrl] = useState<string | null>(null)
  const [googleCopied, setGoogleCopied] = useState(false)
  const googleLinkRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let stop = false
    api
      .llmModels()
      .then((result) => {
        if (stop || result.models.length === 0) return
        setModels(result.models)
        // An old model id (from before the provider was chosen) would be sent
        // with every request and silently replaced by the backend default.
        if (!result.models.some((model) => model.id === settings.llmModel)) {
          const next = result.current || result.models[0]?.id
          if (next) onChange({ llmModel: next })
        }
      })
      .catch(() => undefined)
    return () => {
      stop = true
    }
  }, [onChange, settings.llmModel])

  async function check() {
    setChecking(true)
    try {
      const next = await api.health()
      setHealth(next)
      // The glasses read `llm` from /health; "Check now" is the manual path
      // back from "not configured" (the key was added to .env, the backend was
      // restarted), so they must hear about it without a WebView reload.
      window.dispatchEvent(new Event(HEALTH_EVENT))
    } catch {
      // The backend did not answer: "error", not "off". `off` means "no key",
      // and claiming that without an answer is a lie the glasses do not make.
      setHealth({ backend: 'error', llm: 'error', checkedAt: new Date().toISOString() })
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    // First check runs outside the effect body so the effect does not set state
    // synchronously (React 19 lint rule); `checking` already starts as true.
    let stop = false
    api
      .health()
      .then((h) => {
        if (stop) return
        setHealth(h)
        setChecking(false)
      })
      .catch(() => {
        if (stop) return
        // Same rule as `check()`: no answer is "error", not "not configured".
        setHealth({ backend: 'error', llm: 'error', checkedAt: new Date().toISOString() })
        setChecking(false)
      })
    return () => {
      stop = true
    }
  }, [])

  // The Google status is asked on open and when the window comes back: that is
  // exactly when the person returns from the consent page in another browser.
  // No interval: a status left open overnight must not keep asking.
  useEffect(() => {
    let stop = false
    const load = () => {
      api
        .googleStatus()
        .then((next) => {
          if (!stop) setGoogle(next)
        })
        .catch(() => {
          // Keep whatever we knew: a dropped request is not "not connected".
        })
    }
    load()
    const onFocus = () => load()
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stop = true
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  async function connectGoogle() {
    if (googleBusy) return
    setGoogleBusy(true)
    setGoogleError(false)
    setGoogleCopied(false)
    try {
      const { url } = await api.googleStart()
      // Text, not `window.open`: Google refuses to sign in inside the Even
      // WebView, and `localhost:8787` there points at the phone.
      setGoogleUrl(url)
    } catch {
      setGoogleError(true)
    } finally {
      setGoogleBusy(false)
    }
  }

  async function disconnectGoogle() {
    if (googleBusy) return
    setGoogleBusy(true)
    setGoogleError(false)
    try {
      await api.googleDisconnect()
      setGoogle({ connected: false, expiresAt: null, scopes: [] })
      setGoogleUrl(null)
      setGoogleCopied(false)
    } catch {
      setGoogleError(true)
    } finally {
      setGoogleBusy(false)
    }
  }

  async function copyGoogleLink() {
    if (!googleUrl) return
    try {
      await navigator.clipboard.writeText(googleUrl)
      setGoogleCopied(true)
    } catch {
      // An old WebView without clipboard permission: select the field so the
      // person can copy it by hand instead of getting a silent no-op.
      googleLinkRef.current?.select()
    }
  }

  const toneOptions: { value: Tone; label: string }[] = [
    { value: 'short', label: t('phone.settings.tone.short') },
    { value: 'warm', label: t('phone.settings.tone.warm') },
    { value: 'formal', label: t('phone.settings.tone.formal') },
  ]
  const prefetchOptions: { value: PrefetchMode; label: string }[] = [
    { value: 'off', label: t('phone.settings.prefetch.off') },
    { value: 'normal', label: t('phone.settings.prefetch.normal') },
    { value: 'full', label: t('phone.settings.prefetch.full') },
  ]
  // One row of explanation per mode: the choice is a spend decision, and the
  // three answers differ in what they cost, not only in how they are named.
  const prefetchHints: Record<PrefetchMode, string> = {
    off: t('phone.settings.prefetch.offHint'),
    normal: t('phone.settings.prefetch.normalHint'),
    full: t('phone.settings.prefetch.fullHint'),
  }
  const langOptions: { value: Lang; label: string }[] = [
    { value: 'en', label: t('phone.settings.language.en') },
    { value: 'ru', label: t('phone.settings.language.ru') },
  ]

  async function confirm() {
    if (actionBusy) return
    setActionBusy(true)
    setActionError(false)
    try {
      if (dialog === 'disconnect') {
        await onDisconnect()
        setDialog(null)
        void check()
      } else if (dialog === 'delete') {
        await onDelete()
        setDialog(null)
      }
    } catch {
      setActionError(true)
    } finally {
      setActionBusy(false)
    }
  }

  async function saveKey() {
    const value = llmKey.trim()
    if (value.length === 0 || keyBusy) return
    setKeyBusy(true)
    setKeyError(false)
    setKeyStatus(null)
    try {
      await api.setLlmKey(value)
      // One-way by design: the field does not keep the secret after sending.
      setLlmKey('')
      setKeyStatus(api.demo ? 'demo' : 'saved')
      // The glasses pick "not configured" from /health; `check` tells them
      // about the new status without reloading the WebView.
      void check()
    } catch {
      setKeyError(true)
    } finally {
      setKeyBusy(false)
    }
  }

  const quickReply = settings.quickReply
  const quickReplyEmpty = quickReply.trim().length === 0
  const telegramLevel: StatusLevel = settings.telegram ? 'ok' : 'off'
  const currentModelLabel =
    models.find((model) => model.id === settings.llmModel)?.label ?? modelLabel(settings.llmModel)
  // The switch is on screen always: a hidden control would look like a bug to
  // someone who read about the feature. Without Vision it is grey and says why.
  const currentModelSeesImages = models.find((model) => model.id === settings.llmModel)?.vision === true
  const mediaOn = currentModelSeesImages && settings.media

  return (
    <div className="phone__main">
      <ScreenHeader title={t('phone.settings.title')} />
      <div className="phone__scroll">
        <section className="section">
          <h2 className="section__label">{t('phone.settings.quickReply')}</h2>
          <div className="card">
            <TextArea
              value={quickReply}
              maxLength={QUICK_REPLY_MAX}
              placeholder={t('phone.settings.quickReply.placeholder')}
              onChange={(e) => onChange({ quickReply: e.target.value.slice(0, QUICK_REPLY_MAX) })}
              aria-label={t('phone.settings.quickReply')}
            />
            <div className="field-foot">
              <span className="detail dim">{t('phone.settings.quickReply.hint')}</span>
              <span className="detail dim" aria-hidden="true">
                {quickReply.length}/{QUICK_REPLY_MAX}
              </span>
            </div>
            {quickReplyEmpty ? (
              <p className="error-text">{t('phone.settings.quickReply.empty')}</p>
            ) : null}
          </div>
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.settings.tone')}</h2>
          <Segmented
            name="tone"
            label={t('phone.settings.tone')}
            options={toneOptions}
            value={settings.tone}
            onChange={(tone) => onChange({ tone })}
          />
        </section>

        {/* Reply options are generated ahead of the tap (v0.8.5). */}
        <section className="section">
          <h2 className="section__label">{t('phone.settings.prefetch')}</h2>
          <Segmented
            name="prefetch"
            label={t('phone.settings.prefetch')}
            options={prefetchOptions}
            value={settings.prefetch}
            onChange={(prefetch) => onChange({ prefetch })}
          />
          {/* `field-foot` is the existing "hint under a control" slot: a
              margin, no new CSS in a file this ticket does not own. */}
          <div className="field-foot">
            <span className="detail dim">{prefetchHints[settings.prefetch]}</span>
          </div>
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.settings.language')}</h2>
          <Segmented
            name="language"
            label={t('phone.settings.language')}
            options={langOptions}
            value={settings.lang}
            onChange={(lang) => onChange({ lang })}
          />
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.llm.title')}</h2>
          <div className="card">
            <label className="llm-label" htmlFor="llm-key">
              {t('phone.llm.key')}
            </label>
            <Field
              id="llm-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={t('phone.llm.keyPlaceholder')}
              value={llmKey}
              disabled={keyBusy}
              onChange={(e) => {
                setLlmKey(e.target.value)
                setKeyStatus(null)
                setKeyError(false)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveKey()
              }}
            />
            <p className="detail dim">{t('phone.llm.keyHint')}</p>
            {api.demo ? <p className="detail dim">{t('phone.llm.demoNote')}</p> : null}
            {keyStatus ? (
              <p className="detail" role="status">
                {t(keyStatus === 'demo' ? 'phone.llm.demoSaved' : 'phone.llm.saved')}
              </p>
            ) : null}
            {keyError ? <p className="error-text">{t('phone.common.actionFailed')}</p> : null}
            <div className="llm-actions">
              <Button busy={keyBusy} disabled={llmKey.trim().length === 0} onClick={() => void saveKey()}>
                {t('phone.llm.save')}
              </Button>
            </div>
          </div>

          <div className="card">
            <button
              type="button"
              className="picker-trigger"
              aria-haspopup="dialog"
              onClick={() => setModelSheet(true)}
            >
              <span>{t('phone.llm.model')}</span>
              <span className="picker-trigger__value">{currentModelLabel}</span>
            </button>
          </div>

          {/* Photos and stickers in the model's context (v0.9). `settings.media`
              is kept while a text-only model is chosen: switch back and the
              checkbox returns as it was. */}
          <div className="card switch-row">
            <span id="media-switch-label">{t('phone.settings.media')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={mediaOn}
              aria-labelledby="media-switch-label"
              aria-disabled={currentModelSeesImages ? undefined : true}
              disabled={!currentModelSeesImages}
              className={`switch${mediaOn ? ' switch--on' : ''}`}
              onClick={() => onChange({ media: !settings.media })}
            >
              <span className="switch__knob" aria-hidden="true" />
            </button>
          </div>
          <div className="field-foot">
            <span className="detail dim">
              {currentModelSeesImages
                ? t('phone.settings.media.hint')
                : t('phone.settings.media.noVision')}
            </span>
          </div>
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.google.title')}</h2>
          <div className="card">
            <p className="body">
              {google === null
                ? t('phone.common.loading')
                : google.connected
                  ? t('phone.google.connected', {
                      date: google.expiresAt ? dayMonth(google.expiresAt) : '—',
                    })
                  : google.needsAuth
                    ? t('phone.google.needsAuth')
                    : t('phone.google.off')}
            </p>

            <div className="llm-actions">
              {google?.connected ? (
                <Button variant="secondary" busy={googleBusy} onClick={() => void disconnectGoogle()}>
                  {t('phone.google.disconnect')}
                </Button>
              ) : (
                <Button busy={googleBusy} onClick={() => void connectGoogle()}>
                  {t('phone.google.connect')}
                </Button>
              )}
            </div>

            {googleUrl ? (
              <div className="stack stack--same google-link">
                <label className="llm-label" htmlFor="google-link">
                  {t('phone.google.link')}
                </label>
                <input
                  id="google-link"
                  ref={googleLinkRef}
                  className="field"
                  readOnly
                  spellCheck={false}
                  value={googleUrl}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button variant="secondary" onClick={() => void copyGoogleLink()}>
                  {t(googleCopied ? 'phone.google.copied' : 'phone.google.copy')}
                </Button>
                <p className="detail dim">{t('phone.google.hint')}</p>
              </div>
            ) : null}

            {googleError ? <p className="error-text">{t('phone.common.actionFailed')}</p> : null}
          </div>
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.settings.status')}</h2>
          <button
            type="button"
            className="card"
            style={{
              display: 'block',
              width: '100%',
              border: 0,
              textAlign: 'left',
              cursor: 'pointer',
            }}
            aria-busy={checking || undefined}
            onClick={() => void check()}
          >
            <StatusRow name={t('phone.settings.telegram')} level={telegramLevel} t={t} />
            <StatusRow name={t('phone.settings.backend')} level={health?.backend ?? 'off'} t={t} />
            <StatusRow name={t('phone.settings.llm')} level={health?.llm ?? 'off'} t={t} />
          </button>
          <div className="field-foot">
            <span className="detail dim">
              {health
                ? t('phone.settings.lastChecked', { time: clockTime(health.checkedAt) })
                : t('phone.common.loading')}
            </span>
            <button
              type="button"
              className="linkbtn"
              disabled={checking}
              onClick={() => void check()}
            >
              {t('phone.settings.checkNow')}
            </button>
          </div>
        </section>

        <section className="section">
          <h2 className="section__label">{t('phone.settings.danger')}</h2>
          <div className="card card--flush">
            <button
              type="button"
              className="danger-row"
              onClick={() => {
                setActionError(false)
                setDialog('disconnect')
              }}
            >
              {t('phone.danger.disconnect.action')}
            </button>
            <button
              type="button"
              className="danger-row"
              onClick={() => {
                setActionError(false)
                setDialog('delete')
              }}
            >
              {t('phone.danger.delete.action')}
            </button>
          </div>
        </section>
      </div>

      {dialog === 'disconnect' ? (
        <Sheet
          title={t('phone.danger.disconnect.title')}
          body={t('phone.danger.disconnect.body')}
          onClose={() => {
            if (!actionBusy) setDialog(null)
          }}
        >
          {actionError ? <p className="error-text">{t('phone.common.actionFailed')}</p> : null}
          <Button variant="danger" busy={actionBusy} onClick={() => void confirm()}>
            {t('phone.danger.disconnect.action')}
          </Button>
          <Button variant="secondary" disabled={actionBusy} onClick={() => setDialog(null)}>
            {t('phone.common.cancel')}
          </Button>
        </Sheet>
      ) : null}

      {dialog === 'delete' ? (
        <Sheet
          title={t('phone.danger.delete.title')}
          body={t('phone.danger.delete.body')}
          onClose={() => {
            if (!actionBusy) setDialog(null)
          }}
        >
          {actionError ? <p className="error-text">{t('phone.common.actionFailed')}</p> : null}
          <Button variant="danger" busy={actionBusy} onClick={() => void confirm()}>
            {t('phone.danger.delete.action')}
          </Button>
          <Button variant="secondary" disabled={actionBusy} onClick={() => setDialog(null)}>
            {t('phone.common.cancel')}
          </Button>
        </Sheet>
      ) : null}
      {modelSheet ? (
        <Sheet title={t('phone.llm.model')} onClose={() => setModelSheet(false)}>
          {models.map((model) => (
            <button
              key={model.id}
              type="button"
              className="picker-row"
              aria-pressed={settings.llmModel === model.id}
              onClick={() => {
                onChange({ llmModel: model.id })
                setModelSheet(false)
              }}
            >
              <span>{model.label}</span>
              {settings.llmModel === model.id ? <CheckIcon size={20} /> : null}
            </button>
          ))}
        </Sheet>
      ) : null}
    </div>
  )
}

function StatusRow({
  name,
  level,
  t,
}: {
  name: string
  level: StatusLevel
  t: TFunc
}) {
  return (
    <span className="status-row">
      <span className="status-row__dot" data-level={level} aria-hidden="true" />
      <span className="status-row__name">{name}</span>
      <span className="status-row__value">{t(STATUS_KEY[level])}</span>
    </span>
  )
}
