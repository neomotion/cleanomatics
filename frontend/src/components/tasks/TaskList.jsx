import EmptyState from '../ui/EmptyState.jsx'
import ErrorBanner from '../ui/ErrorBanner.jsx'
import TaskCard from './TaskCard.jsx'

function Skeleton() {
  return (
    <div className="task-list" role="status">
      <span className="sr-only">Loading tasks</span>
      {[1, 2, 3, 4, 5].map((row) => (
        <div key={row} className="skeleton-row">
          <span className="skeleton" />
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      ))}
    </div>
  )
}

export default function TaskList({ taskList, onCreate, onAction }) {
  const { tasks, loading, error, hasFilters, clearFilters, refresh } = taskList

  if (error) return <ErrorBanner message={error.message} onRetry={refresh} />
  if (!tasks) return <Skeleton />

  if (tasks.length === 0) {
    return hasFilters ? (
      <EmptyState title="No tasks match these filters" text="Try a different search, or clear the filters to see every task.">
        <button type="button" className="button" onClick={clearFilters}>
          Clear filters
        </button>
      </EmptyState>
    ) : (
      <EmptyState title="No tasks yet" text="Create your first task, or ask the assistant to create one for you.">
        <button type="button" className="button button-primary" onClick={onCreate}>
          New task
        </button>
      </EmptyState>
    )
  }

  return (
    <ul className="task-list" aria-busy={loading}>
      {tasks.map((task) => (
        <TaskCard key={task.id} task={task} onAction={onAction} />
      ))}
    </ul>
  )
}
