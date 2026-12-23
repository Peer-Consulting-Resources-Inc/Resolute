// What is typed in the mortgage drawer before it is saved to its requirement,
// kept on this computer so that a closed tab, a lost session or Back does not lose
// it. One per person, order and requirement; gone once saved, discarded or signed
// out, and after a week in any case.
const PREFIX = 'resolute:lienDraft:v1:'
const WEEK = 7 * 24 * 60 * 60 * 1000

export const lienDraftKey = (userId, orderId, reqId) => `${PREFIX}${[userId, orderId, reqId].map(encodeURIComponent).join(':')}`

const parse = (key) => { try { const d = JSON.parse(localStorage.getItem(key)); return d?.draft && typeof d.draft === 'object' && Date.now() - d.savedAt < WEEK ? d : null } catch { return null } }
const ours = () => Object.keys(localStorage).filter(k => k.startsWith(PREFIX))
// Private windows and full storage throw: the drawer then works as without this.
const quietly = (fn) => { try { fn() } catch { /* nothing kept */ } }

/** { draft, savedAt } or null. Also throws away anyone's that are too old. */
export function readLienDraft(key) {
  quietly(() => ours().filter(k => !parse(k)).forEach(k => localStorage.removeItem(k)))
  return parse(key)
}
export const keepLienDraft = (key, draft) => quietly(() => localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), draft })))
export const dropLienDraft = (key) => quietly(() => localStorage.removeItem(key))
/** Signing out leaves none of this person's behind. */
export const dropLienDrafts = (userId) => quietly(() => ours().filter(k => k.startsWith(`${PREFIX}${encodeURIComponent(userId)}:`)).forEach(k => localStorage.removeItem(k)))
