// The documents of an order by kind. The first file of a stage is named on the
// order itself (workflow.screenerDoc / examinerDoc), as it always was; further
// files are found through the server's document list. A client's attachments are
// all named on the order (workflow.clientDocs).
import { useEffect, useState } from 'react'
import { listOrderDocuments, serverDocumentRefs, discardDocument } from './backend'
import { settleUploads, useSettledCount, useUploads } from './uploads'

const RETRY_MS = 5000
const NAMED = { screener: 'screenerDoc', examiner: 'examinerDoc', client: 'clientDocs' }
const same = (a, b) => (a.documentId ? a.documentId === b.documentId : a.id === b.id)

/** Those named on the order first, then the listed ones; each document once. */
export function documentsOf(order, kind, listed) {
  const all = [order?.workflow?.[NAMED[kind]] || [], (listed || []).filter((d) => d.kind === kind)].flat()
  return all.filter((d, i) => all.findIndex((x) => same(x, d)) === i)
}

/** [the server's list of an order's documents (null until read), its setter, whether reading it failed]. */
export function useOrderDocuments(order) {
  const id = order?.id, version = order?.updatedAt, settledCount = useSettledCount(id)
  const finished = useUploads(id).filter((u) => u.status === 'done').map((u) => u.id).join()
  const [listed, setListed] = useState(null)
  const [failures, setFailures] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!serverDocumentRefs || !id) return undefined
    let alive = true, again
    listOrderDocuments(id).then((list) => {
      if (!alive) return
      if (!list) { again = setTimeout(() => setFailures((n) => n + 1), RETRY_MS); setFailed(true); return }
      setListed(list); setFailed(false)
      if (finished) settleUploads(finished.split(','))
    })
    return () => { alive = false; clearTimeout(again) }
    // `finished` is what this request will include; it is not a reason to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, version, settledCount, failures])
  return [listed, setListed, failed]
}

/** One kind of document on an order, for the person adding them. */
export function useDocumentsOfKind(order, kind) {
  const [listed, setListed, failed] = useOrderDocuments(order)
  const uploads = useUploads(order?.id, kind)
  const [removed, setRemoved] = useState([])
  const documents = [...documentsOf(order, kind, listed), ...uploads.filter((u) => u.status === 'done').map((u) => ({ ...u.ref, mine: true }))]
    .filter((d, i, all) => all.findIndex((x) => same(x, d)) === i && !removed.includes(d.documentId || d.id))
    .map((d) => ({ ...d, mine: listed?.find((x) => same(x, d))?.mine ?? d.mine }))
  // The server decides whether a document may still be removed, and says why not.
  const remove = async (doc) => {
    if (serverDocumentRefs && doc.documentId) await discardDocument(doc)
    setRemoved((r) => [...r, doc.documentId || doc.id])
    setListed((l) => l && l.filter((d) => !same(d, doc)))
    if (uploads.some((u) => u.id === doc.id)) settleUploads([doc.id])
  }
  return { documents, uploads: uploads.filter((u) => u.status !== 'done'), remove, total: (listed || []).length, failed }
}
