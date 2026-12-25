export default function ConfirmationCard({ task, resolution, busy, onResolve }) {
  const disabled = busy || Boolean(resolution)
  return (
    <div
      className={resolution ? 'confirmation confirmation-resolved' : 'confirmation'}
      role="group"
      aria-label={`Confirm deleting task ${task.id}`}
    >
      <p className="confirmation-title">Delete this task?</p>
      <p>
        <span className="task-id">#{task.id}</span> {task.title}
      </p>
      <div className="confirmation-actions">
        <button type="button" className="button button-danger" disabled={disabled} onClick={() => onResolve(true)}>
          Confirm
        </button>
        <button type="button" className="button" disabled={disabled} onClick={() => onResolve(false)}>
          Cancel
        </button>
      </div>
      {resolution && <p className="hint">You {resolution} this request.</p>}
    </div>
  )
}
