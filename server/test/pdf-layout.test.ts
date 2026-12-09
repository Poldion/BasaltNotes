import { describe, expect, it } from 'vitest'
import { layoutPage } from '../src/curator/pdfLayout.js'

/** Eintrag wie von pdf.js: x/y in PDF-Koordinaten (y von unten), Höhe 10 */
const item = (str: string, x: number, yTop: number, width = str.length * 5) => ({ str, transform: [10, 0, 0, 10, x, 800 - yTop], width })

describe('PDF nach Lage lesen', () => {
  it('hält Beschriftung und Wert eines Formulars zusammen, auch wenn die Werte zuletzt in der Datei stehen', () => {
    // Kästen gegeneinander versetzt wie auf dem Bogen
    const labels = [item('STÄRKE', 20, 100), item('Wert', 20, 140), item('INTELLIGENZ', 200, 107), item('Wert', 200, 147)]
    const values = [item('8', 20, 120), item('12', 200, 127)]
    const text = layoutPage([...labels, ...values], 800)
    expect(text).toMatch(/STÄRKE\s+8\s+Wert\s+INTELLIGENZ\s+12\s+Wert/)
  })

  it('gibt Tabellen zeilenweise aus', () => {
    const rows = [
      ['Name', 'Bonus', 'Schaden'],
      ['Langschwert', '+5', '1W8+3'],
      ['Dolch', '+4', '1W4+2'],
    ]
    const items = rows.flatMap((r, i) => r.map((s, j) => item(s, 20 + j * 120, 100 + i * 20)))
    expect(layoutPage(items.reverse(), 800)).toBe('Name | Bonus | Schaden\nLangschwert | +5 | 1W8+3\nDolch | +4 | 1W4+2')
  })

  it('lässt vorgedruckte Kästchen-Buchstaben weg', () => {
    const items = [item('Zauber', 20, 50), ...Array.from({ length: 10 }, (_, i) => item('K', 300, 100 + i * 20))]
    expect(layoutPage(items, 800)).toBe('Zauber')
  })
})
