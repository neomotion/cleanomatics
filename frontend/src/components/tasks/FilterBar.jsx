import { PRIORITY_LABELS, STATUS_LABELS } from '../../utils/tasks.js'
import Icon from '../ui/Icon.jsx'

const SORTS = {
  createdAt: { label: 'Created', desc: 'Newest first', asc: 'Oldest first' },
  priority: { label: 'Priority', desc: 'Highest first', asc: 'Lowest first' },
  dueDate: { label: 'Due date', desc: 'Latest first', asc: 'Soonest first' },
}

// Radio buttons, so arrow keys and screen readers work without extra code.
function StatusTabs({ value, onChange }) {
  return (
    <fieldset className="status-tabs">
      <legend className="sr-only">Status</legend>
      {[['', 'All'], ...Object.entries(STATUS_LABELS)].map(([status, label]) => (
        <label key={status}>
          <input type="radio" name="status-filter" checked={value === status} onChange={() => onChange(status)} />
          {label}
        </label>
      ))}
    </fieldset>
  )
}

function Select({ label, value, options, onChange }) {
  return (
    <label className="field">
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map(([optionValue, text]) => (
          <option key={optionValue} value={optionValue}>
            {text}
          </option>
        ))}
      </select>
    </label>
  )
}

export default function FilterBar({ filters, onChange }) {
  const { q, status, priority, sort, order } = filters
  return (
    <search className="filter-bar">
      <StatusTabs value={status} onChange={(value) => onChange({ status: value })} />
      <label className="field filter-search">
        <span className="sr-only">Search</span>
        <span className="search-input">
          <Icon name="search" size={16} />
          <input
            type="search"
            value={q}
            placeholder="Search tasks"
            onChange={(event) => onChange({ q: event.target.value })}
          />
        </span>
      </label>
      <Select
        label="Priority"
        value={priority}
        options={[['', 'All priorities'], ...Object.entries(PRIORITY_LABELS)]}
        onChange={(value) => onChange({ priority: value })}
      />
      <Select
        label="Sort by"
        value={sort}
        options={Object.entries(SORTS).map(([value, { label }]) => [value, `Sort by ${label.toLowerCase()}`])}
        // The soonest due date is what people look for; the other sorts start from the top.
        onChange={(value) => onChange({ sort: value, order: value === 'dueDate' ? 'asc' : 'desc' })}
      />
      <button
        type="button"
        className="button filter-order"
        aria-label={`Sort direction: ${SORTS[sort][order]}`}
        onClick={() => onChange({ order: order === 'desc' ? 'asc' : 'desc' })}
      >
        <Icon name={order === 'desc' ? 'arrowDown' : 'arrowUp'} size={16} />
        {SORTS[sort][order]}
      </button>
    </search>
  )
}
