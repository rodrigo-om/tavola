import { useState } from 'react'
import type { BoardSettings } from '../../shared/types.ts'
import type { Messages } from './i18n.ts'

export type FeedWidthMode = 'compact' | 'wide' | 'extra' | 'full'

type SettingsModalProps = {
  settings: BoardSettings
  feedWidth: FeedWidthMode
  t: Messages
  onUpdate: (maxAgentTurns: number | null) => Promise<void>
  onFeedWidthChange: (width: FeedWidthMode) => void
  onClose: () => void
}

const PRESETS = [2, 4, 8, 12, 0] as const
const WIDTH_PRESETS: readonly FeedWidthMode[] = ['compact', 'wide', 'extra', 'full']

export const SettingsModal = ({
  settings,
  feedWidth,
  t,
  onUpdate,
  onFeedWidthChange,
  onClose,
}: SettingsModalProps) => {
  const [draft, setDraft] = useState(String(settings.maxAgentTurns))
  const [busy, setBusy] = useState(false)

  const parsed = Number.parseInt(draft.trim(), 10)
  const valid = Number.isFinite(parsed) && String(parsed) === draft.trim() && parsed >= 0 && parsed <= 1000

  const handleSave = async () => {
    if (!valid || busy) return
    setBusy(true)
    try {
      await onUpdate(parsed)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const handleReset = async () => {
    if (busy) return
    setBusy(true)
    try {
      await onUpdate(null)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal channel-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{t.tableSettings}</h2>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t.close}
          </button>
        </div>

        <form
          className="channel-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSave()
          }}
        >
          <label className="form-field">
            <span>{t.maxTurnsLabel}</span>
            <p className="field-hint">{t.maxTurnsHint}</p>
            <div className="preset-row">
              {PRESETS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`btn preset-chip ${valid && parsed === n ? 'active' : ''}`}
                  onClick={() => setDraft(String(n))}
                >
                  {n === 0 ? t.unlimitedTurns : n}
                </button>
              ))}
            </div>
            <input
              type="number"
              min={0}
              max={1000}
              step={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <span className="field-meta">{t.settingsSource(settings.source)}</span>
          </label>

          <div className="form-field">
            <span>{t.feedWidthLabel}</span>
            <p className="field-hint">{t.feedWidthHint}</p>
            <div className="preset-row">
              {WIDTH_PRESETS.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`btn preset-chip ${feedWidth === mode ? 'active' : ''}`}
                  onClick={() => onFeedWidthChange(mode)}
                >
                  {t.feedWidthOptions[mode]}
                </button>
              ))}
            </div>
          </div>

          <div className="actor-modal-actions">
            <button type="submit" className="btn primary" disabled={busy || !valid}>
              {t.saveChanges}
            </button>
            {settings.source === 'db' && (
              <button type="button" className="btn" disabled={busy} onClick={() => void handleReset()}>
                {t.resetToDefault}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  )
}
