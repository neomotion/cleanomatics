import { PRIORITY_LABELS, STATUS_LABELS } from '../../utils/tasks.js'
import Icon from '../ui/Icon.jsx'

const SORTS = {
  createdAt: { label: 'Created', desc: 'Newest first', asc: 'Oldest first' },
  priority: { label: 'Priority', desc: 'Highest first', asc: 'Lowest first' },
  dueDate: { label: 'Due date', desc: 'Latest first', asc: 'Soonest first' },
}

function Select({ label, value, options, onChange }) {
  return (
    <label className="field">
      <span>{label}</span>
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
      <label className="field filter-search">
        <span>Search</span>
        <span className="search-input">
          <Icon name="search" size={16} />
          <input
            type="search"
            value={q}
            placeholder="Title or description"
            onChange={(event) => onChange({ q: event.target.value })}
          />
        </span>
      </label>
      <Select
        label="Status"
        value={status}
        options={[['', 'All statuses'], ...Object.entries(STATUS_LABELS)]}
        onChange={(value) => onChange({ status: value })}
      />
      <Select
        label="Priority"
        value={priority}
        options={[['', 'All priorities'], ...Object.entries(PRIORITY_LABELS)]}
        onChange={(value) => onChange({ priority: value })}
      />
      <Select
        label="Sort by"
        value={sort}
        options={Object.entries(SORTS).map(([value, { label }]) => [value, label])}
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
