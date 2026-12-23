// The two staff workspaces: Admin (/admin) and Production (/user). An admin may
// work in both; everybody else stays in their own portal. This only decides what
// is SHOWN: the server and the database decide what anyone may read or change.
//
// The URL says which workspace is open. The last one an admin used is remembered
// for this browser tab only, so "/" and the next sign-in return to it.
const KEY = 'resolute:workspace'

/** May this role open the portal mounted at /<area>? */
export const canEnter = (role, area) => role === area || (role === 'admin' && area === 'user')

export function rememberWorkspace(area) {
  try { sessionStorage.setItem(KEY, area) } catch { /* storage unavailable: nothing is remembered */ }
}
export function forgetWorkspace() {
  try { sessionStorage.removeItem(KEY) } catch { /* nothing to forget */ }
}

/** Where a signed-in person starts. */
export function homeFor(role) {
  let last = null
  try { last = sessionStorage.getItem(KEY) } catch { /* as if never chosen */ }
  return role === 'admin' && last === 'user' ? '/user' : `/${role}`
}

/** Where to go after signing in: the page they asked for, if it is theirs. */
export function landingFor(role, from) {
  const area = typeof from === 'string' ? from.match(/^\/([a-z]+)(?=[/?#]|$)/)?.[1] : null
  return area && canEnter(role, area) ? from : homeFor(role)
}

/** Whether an order on the production desk is this person's to work: a
 *  production user works their own; an admin any, whoever it is assigned to. */
export const worksOnDesk = (order, user) => order.assignedTo === 'user'
  && (user?.role === 'admin' ? order.status !== 'cancelled' : order.assignedUserId === user?.id)
