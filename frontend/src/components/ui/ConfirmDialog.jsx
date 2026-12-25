import { useState } from 'react'
import Dialog from './Dialog.jsx'
import ErrorBanner from './ErrorBanner.jsx'

export default function ConfirmDialog({ title, confirmLabel, onConfirm, onClose, children }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  async function handleConfirm() {
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  return (
    <Dialog title={title} onClose={onClose} busy={busy}>
      <div className="dialog-body">
        {error && <ErrorBanner message={error.message} />}
        {children}
      </div>
      <footer className="dialog-footer">
        <button type="button" className="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="button button-danger" onClick={handleConfirm} disabled={busy}>
          {busy ? 'Working...' : confirmLabel}
        </button>
      </footer>
    </Dialog>
  )
}
