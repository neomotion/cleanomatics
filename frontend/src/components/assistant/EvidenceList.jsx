import Icon from '../ui/Icon.jsx'

export default function EvidenceList({ evidence }) {
  if (evidence.length === 0) return null
  return (
    <section className="reply-section">
      <h4>Sources</h4>
      {evidence.map(({ docId, title, score, snippet }, index) => (
        <details key={`${docId}-${index}`} className="chip">
          <summary>
            <Icon name="document" size={14} />
            <span className="chip-name">{title}</span>
            <span className="chip-meta">score {score.toFixed(2)}</span>
          </summary>
          <blockquote>{snippet}</blockquote>
        </details>
      ))}
    </section>
  )
}
