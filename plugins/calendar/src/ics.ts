import { api, tr } from '@basaltnotes/plugin-sdk/web'

/**
 * Kalenderdatei laden und als Download anbieten. Über api() geht die Anmeldung mit (Cookie oder Token);
 * der Download über eine blob:-Adresse funktioniert auch in der Android-App.
 */
export async function downloadIcs(path: string, fileName: string): Promise<void> {
  const ics = await api<string>(path, { text: true })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }))
  a.download = `${fileName.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || tr('Termine')}.ics`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
}
