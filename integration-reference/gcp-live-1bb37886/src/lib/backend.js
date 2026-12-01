// Backend seam — the single place the app gets its data/auth/realtime/storage
// provider (ADR 0002). The app imports every backend function from here and
// never from a concrete provider, so swapping Supabase for the GCP-native stack
// is a one-line selection, not a hunt across the codebase.
//
// Selection is build-time: VITE_BACKEND picks the provider, defaulting to
// `supabase` so every existing build (Vercel included) behaves exactly as
// before. `gcp` selects the Cloud SQL + Firebase provider (Firebase sign-in and
// the data API in services/api; what it serves is listed in the provider's
// header and docs/GCP-PARITY.md). VITE_BACKEND is a compile-time constant, so the
// branch folds away; the Firebase SDK (loaded lazily by the gcp provider) never
// ships in a Supabase build, though the small gcp provider module itself does.
import * as supabaseProvider from './backends/supabase'
import * as gcpProvider from './backends/gcp'

const provider = import.meta.env.VITE_BACKEND === 'gcp' ? gcpProvider : supabaseProvider

// Re-export the whole contract from the selected provider. Keep this list in
// sync with the provider surface — a name present here but missing on a provider
// is a contract gap (it re-exports as undefined), which the providers' matching
// shapes are meant to prevent.
export const {
  // config flag (true when the ACTIVE backend's DATA is configured; false ⇒ mock data)
  isSupabaseConfigured,
  // which provider, whether its sign-in is configured (false on gcp ⇒ sign-in
  // refused with authConfigError, never the demo accounts), and a dev notice
  backendName, isAuthConfigured, authConfigError, backendNotice,
  // whether portal messages and document storage exist on this backend (on gcp
  // only when its API is configured: otherwise those screens say "not
  // available" instead of keeping a local copy)
  messagingAvailable, documentsAvailable,
  // documents: uploads persist to the backend (else the in-browser demo), the
  // server lists client attachments itself, the typer's draft is saved, and the
  // client-side size limit (null = none beyond the backend's own)
  documentsStored, serverDocumentRefs, fulfillmentStored, maxDocumentBytes,
  // communication: message attachments, the activity trail recorded by the
  // server, in-app notifications from the server, and whether the delivery
  // screen offers email (false where nothing can be emailed)
  messageAttachmentsAvailable, serverActivity, serverNotifications, emailDeliveryOffered,
  // an order change + its message (and a clarification answer + its reply) are
  // one request on this backend (else two independent writes, as before)
  orderMessagesAtomic,
  // payments: the client's report and the billing owner's decision go to the
  // server's payment endpoints (else markOrderPayment / saveOrder, as before);
  // whether payment terms / statements and vendor payouts / subscriptions persist
  serverPayments, billingTermsAvailable, vendorPayoutsAvailable,
  // whether email preferences persist, and what the deployment says about email
  // ('ses' | 'off' on gcp; null where the backend does not say)
  notificationPrefsLive, notificationDelivery,
  // auth
  getCurrentUser, getAccessToken, signIn, signOut, onAuthChange, updatePassword, onPasswordRecovery,
  passwordResetAvailable, requestPasswordReset,
  // administrator account management (+ what this backend supports)
  userAdmin, listUsers, createUser, updateUser, activateUser, setUserActive, resetUserPassword, removeUser,
  // orders
  fetchOrders, fetchOrderById, saveOrder, insertOrder, subscribeOrders, subscribeNotifications,
  // support messages
  fetchSupportMessages, insertSupportMessage, markOrderPayment, cancelOrderRpc, respondClarificationRpc, subscribeSupport,
  // client payments (server-decided report / verification), and statements
  reportPayment, verifyPayment, reportStatementPayment, verifyStatementPayment,
  // additional fees (staff raise, the owning client decides) and Admin client
  // creation: GCP only, and only when the build enables them (else false, and
  // the functions refuse without sending anything)
  feesAvailable, raiseOrderCharge, resolveOrderCharge, clientCreationAvailable, createAdminClient,
  // fulfillment
  fetchFulfillment, saveFulfillment,
  // notification preferences
  fetchNotificationTypes, fetchNotificationPreferences, saveNotificationPreference, clearNotificationPreference,
  // clients
  fetchClients, fetchClientTerms, saveClientTerms,
  // client contacts (per-company people directory)
  fetchContacts, saveContact, deleteContact,
  // client company profile (client-editable half of Company Settings)
  fetchClientProfile, saveClientProfile,
  // vendors & payouts (gcp: fetchPayouts / setOrderPayout / markPayoutPaid on the version read)
  fetchVendors, saveVendorCycle, savePayoutLedger, fetchPayouts, setOrderPayout, markPayoutPaid,
  // subscriptions
  fetchSubscriptions, saveSubscription, markSubscriptionPaid,
  // audit trail
  fetchActivity, fetchOrderActivity, logEvent,
  // in-app notifications
  fetchNotifications, markNotificationsRead, markAllNotificationsRead,
  // staff roster / ids
  fetchProfiles, nextOrderId,
  // storage
  uploadDocument, removeDocument, openDocument, discardDocument, listOrderDocuments,
} = provider
