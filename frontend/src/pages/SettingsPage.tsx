import { SettingsProviders, SettingsShell } from './settings/SettingsShell'

/** #2171, #9493 — Settings by group and page, at `/settings/<group>/<page>`: each page's sections in one shell. */
export function SettingsPage() {
  return (
    <SettingsProviders>
      <SettingsShell />
    </SettingsProviders>
  )
}
