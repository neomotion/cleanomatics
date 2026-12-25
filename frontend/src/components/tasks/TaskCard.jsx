import { formatDate } from '../../utils/tasks.js'
import Icon from '../ui/Icon.jsx'
import DueDate from './DueDate.jsx'
import TaskBadges from './TaskBadges.jsx'

const ACTIONS = [
  { type: 'view', label: 'View', icon: 'eye' },
  { type: 'edit', label: 'Edit', icon: 'edit' },
  { type: 'delete', label: 'Delete', icon: 'trash' },
]

export default function TaskCard({ task, onAction }) {
  return (
    <li className={`task-card task-${task.status}`}>
      <div className="task-main">
        <h3>
          <span className="task-id">#{task.id}</span> {task.title}
        </h3>
        <p className="task-description">{task.description}</p>
      </div>
      <div className="task-actions">
        {ACTIONS.map(({ type, label, icon }) => (
          <button
            key={type}
            type="button"
            className={`icon-button action-button action-${type}`}
            title={label}
            aria-label={`${label} ${task.title}`}
            onClick={() => onAction(type, task)}
          >
            <Icon name={icon} />
          </button>
        ))}
      </div>
      <div className="task-meta">
        <div className="badges">
          <TaskBadges task={task} />
        </div>
        <dl className="task-dates">
          <div>
            <dt>Due</dt>
            <dd>
              <DueDate task={task} />
            </dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatDate(task.createdAt)}</dd>
          </div>
        </dl>
      </div>
    </li>
  )
}
