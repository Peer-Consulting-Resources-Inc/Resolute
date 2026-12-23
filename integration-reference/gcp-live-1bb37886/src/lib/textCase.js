// Shift+F3 as in Word: UPPER -> lower -> Title Case -> UPPER.
const KEEP = /(?<![\p{L}\p{N}'’.])(?:LLC|LP|INC|II|III|IV|USA)(?![\p{L}\p{N}'’])/giu
const up = (s) => s.toUpperCase()

export const titleCase = (s) => s.toLowerCase()
  .replace(/(?<![\p{L}\p{N}])(?<![\p{L}\p{N}]['’])\p{L}/gu, up)   // the first letter of each word: Jane's, Smith-Jones, 1st
  .replace(/(?<!\p{L})[OD]['’]\p{L}/gu, up)                        // O'Brien, D'Angelo
  .replace(/(?<!\p{L})(?:\p{L}\.){2,}/gu, up)                      // N.A., L.L.C.
  .replace(KEEP, up)

export const nextCase = (s) => {
  const lower = s.toLowerCase()
  if (s === lower) return s === up(s) ? s : titleCase(s)
  return s === up(s) ? lower : up(s)
}

/** keydown handler: changes the selection, or the whole field when nothing is selected. */
export function changeCase(e) {
  if (e.key !== 'F3' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
  e.preventDefault()                                               // the browser's own Shift+F3 is "find previous"
  const el = e.target
  if (!el.matches?.('textarea, input:not([type]), input[type="text"]') || el.closest('[data-no-case]') || el.readOnly || el.disabled) return
  const { selectionStart, selectionEnd, value } = el
  const some = selectionEnd > selectionStart
  const from = some ? selectionStart : 0, to = some ? selectionEnd : value.length
  const text = nextCase(value.slice(from, to))
  if (text === value.slice(from, to)) return
  el.setSelectionRange(from, to)
  // Typed in rather than set, so that Ctrl+Z undoes it and the form sees it.
  if (!document.execCommand('insertText', false, text)) {
    el.setRangeText(text, from, to)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  el.setSelectionRange(some ? from : selectionStart, some ? from + text.length : selectionStart)
}
