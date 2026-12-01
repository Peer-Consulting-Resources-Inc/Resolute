// Additional-fee writes for OrderContext (GCP, when the build enables them):
// staff raise a fee, the owning client approves or declines it. Same contract as
// the context's payment actions (reportOrderPayment): the server builds, stores
// and audits the change and tells the people concerned, and the order shows it
// only once stored -- never an optimistic local copy. On success the stored
// order replaces the local one and the activity feed is re-read; on a refusal
// the order is re-read from the server and the reason returned. Each action
// resolves { ok: true } or { ok: false, error } and never rejects.
export const FEES_UNAVAILABLE = 'Additional fees are not available here — nothing was saved.'

export function makeFeeActions({ available, raise, resolve, setOrders, reloadActivity, reloadOne }) {
  const write = (orderId, call) => {
    if (!available) return Promise.resolve({ ok: false, error: FEES_UNAVAILABLE })
    return Promise.resolve().then(call).then((stored) => {
      setOrders((os) => os.map((o) => (o.id === orderId ? stored : o)))
      reloadActivity()
      return { ok: true }
    }, (e) => {
      reloadOne(orderId)
      return { ok: false, error: (e && e.message) || 'Not recorded — nothing was confirmed; try again.' }
    })
  }
  return {
    // { label, amount } -> the server's pending fee on the stored order.
    raiseCharge: (order, { label, amount }) => write(order.id, () => raise(order.id, { label, amount })),
    // decision: 'approved' | 'declined', on one pending fee of the client's own order.
    resolveCharge: (order, chargeId, decision) => write(order.id, () => resolve(order.id, chargeId, decision)),
  }
}
