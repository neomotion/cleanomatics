import { formatDateTime } from '../../utils/tasks.js'
import Dialog from '../ui/Dialog.jsx'
import DueDate from './DueDate.jsx'
import TaskBadges from './TaskBadges.jsx'

export default function TaskModal({ task, onEdit, onClose }) {
  return (
    <Dialog title={task.title} onClose={onClose}>
      <div className="dialog-body">
        <div className="badges">
          <TaskBadges task={task} />
        </div>
        <p className="task-full-description">{task.description}</p>
        <dl className="task-facts">
          <dt>Task number</dt>
          <dd>#{task.id}</dd>
          <dt>Due</dt>
          <dd>
            <DueDate task={task} />
          </dd>
          <dt>Created</dt>
          <dd>{formatDateTime(task.createdAt)}</dd>
          <dt>Updated</dt>
          <dd>{formatDateTime(task.updatedAt)}</dd>
        </dl>
      </div>
      <footer className="dialog-footer">
        <button type="button" className="button" onClick={onClose}>
          Close
        </button>
        <button type="button" className="button button-primary" onClick={onEdit}>
          Edit
        </button>
      </footer>
    </Dialog>
  )
}
