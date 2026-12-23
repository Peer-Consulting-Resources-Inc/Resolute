// Thousands separators in an amount while it is typed. What is stored stays the
// plain digits and point it always was.
export const cleanMoney = (text) => String(text ?? '').replace(/[^0-9.]/g, '')

/** 1250000.5 -> 1,250,000.5; anything that is not a plain amount as it is. */
export const showMoney = (stored) => {
  const s = String(stored ?? '')
  const m = /^(\d+)(\.\d*)?$/.exec(s)
  return m ? m[1].replace(/\B(?=(\d{3})+$)/g, ',') + (m[2] || '') : s
}

/**
 * After a keystroke: the field held `before`, now holds `text` with the caret at
 * `caret` -> { stored, shown, caret }, the caret still beside the same digit.
 * Deleting a separator deletes the digit next to it, or the key would do nothing.
 */
export function typeMoney(before, text, caret, forward = false) {
  let stored = cleanMoney(text), at = cleanMoney(text.slice(0, caret)).length
  if (text.length < before.length && stored === cleanMoney(before)) {
    if (!forward) at = Math.max(0, at - 1)
    stored = stored.slice(0, at) + stored.slice(at + 1)
  }
  const shown = showMoney(stored)
  let i = 0
  for (let seen = 0; i < shown.length && seen < at; i++) if (shown[i] !== ',') seen++
  return { stored, shown, caret: i }
}
