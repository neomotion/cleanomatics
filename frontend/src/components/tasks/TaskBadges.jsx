import { PRIORITY_LABELS, STATUS_LABELS } from '../../utils/tasks.js'
import Badge from '../ui/Badge.jsx'

export default function TaskBadges({ task }) {
  return (
    <>
      <Badge tone={task.status} icon={task.status}>
        {STATUS_LABELS[task.status]}
      </Badge>
      <Badge tone={task.priority} icon={task.priority}>
        {PRIORITY_LABELS[task.priority]} priority
      </Badge>
      {task.createdBy === 'assistant' && (
        <Badge tone="assistant" icon="chat">
          Assistant
        </Badge>
      )}
    </>
  )
}
