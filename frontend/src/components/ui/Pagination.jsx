import Icon from './Icon.jsx'

export default function Pagination({ page, pageCount, onChange }) {
  if (pageCount <= 1) return null
  return (
    <nav className="pagination" aria-label="Task pages">
      <button type="button" className="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>
        <Icon name="chevronLeft" size={16} />
        Previous
      </button>
      <span aria-live="polite">
        Page {page} of {pageCount}
      </span>
      <button type="button" className="button" disabled={page >= pageCount} onClick={() => onChange(page + 1)}>
        Next
        <Icon name="chevronRight" size={16} />
      </button>
    </nav>
  )
}
