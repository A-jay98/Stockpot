import { useState } from 'react'
import { ApiError } from '../../api/problem'
import { Page } from '../../app/Page'
import { Button, Field, Input, Switch, toast } from '../../ui'
import { useMealPlanning } from '../plan/flag'
import { type Preferences, usePreferences, useSavePreferences } from './api'

const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'

function PreferencesForm({ initial }: { initial: Preferences }) {
  const [form, setForm] = useState(initial)
  const save = useSavePreferences()
  const mealPlanning = useMealPlanning()
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)
  const set = <K extends keyof Preferences>(k: K, v: Preferences[K]) =>
    setForm((f) => ({ ...f, [k]: v }))
  return (
    <form
      aria-label="Alert preferences"
      className="flex flex-col gap-3.5 rounded-lg bg-surface p-4 shadow-card"
      onSubmit={(e) => {
        e.preventDefault()
        // Send only what changed, so untouched fields keep following the defaults.
        const changed = Object.fromEntries(
          Object.entries(form).filter(([k, v]) => initial[k as keyof Preferences] !== v),
        )
        save.mutate(changed, {
          onSuccess: () => toast({ title: 'Saved', tone: 'success' }),
          onError: (err) =>
            toast({ title: 'Could not save', description: errorText(err), tone: 'error' }),
        })
      }}
    >
      <h2 className="t-title m-0">Daily digest</h2>
      <Field
        label="Digest time"
        hint="Toronto time. One digest a day, only when something needs attention."
      >
        {(p) => (
          <Input
            {...p}
            type="time"
            required
            value={form.digestTime}
            onChange={(e) => set('digestTime', e.target.value)}
          />
        )}
      </Field>
      <Field label="Expiring soon means within (days)">
        {(p) => (
          <Input
            {...p}
            type="number"
            inputMode="numeric"
            min={0}
            max={30}
            required
            value={form.leadDays}
            onChange={(e) => set('leadDays', Number(e.target.value))}
          />
        )}
      </Field>
      <div className="flex items-center gap-3">
        <div className="flex flex-1 flex-col">
          <label htmlFor="low-alerts" className="t-body m-0">
            Running low
          </label>
          <span className="t-body-sm text-ink-muted">
            Once per item, and not while it's on the shopping list.
          </span>
        </div>
        <Switch
          id="low-alerts"
          checked={form.lowAlerts}
          onCheckedChange={(v) => set('lowAlerts', v)}
        />
      </div>
      {mealPlanning && (
        <div className="flex items-center gap-3">
          <div className="flex flex-1 flex-col">
            <label htmlFor="thaw-alerts" className="t-body m-0">
              Thaw reminders
            </label>
            <span className="t-body-sm text-ink-muted">
              The day before, when a planned meal needs something from the freezer.
            </span>
          </div>
          <Switch
            id="thaw-alerts"
            checked={form.thawAlerts}
            onCheckedChange={(v) => set('thawAlerts', v)}
          />
        </div>
      )}
      <Button type="submit" disabled={!dirty || save.isPending} className="self-start">
        Save
      </Button>
    </form>
  )
}

/** Settings → Notifications: digest preferences. */
export function NotificationSettingsPage() {
  const prefs = usePreferences()
  return (
    <Page title="Notifications">
      {prefs.data && <PreferencesForm initial={prefs.data} />}
      {prefs.error && (
        <p role="alert" className="t-body-sm m-0 text-expired">
          {errorText(prefs.error)}
        </p>
      )}
    </Page>
  )
}
