import Icon from '../ui/Icon.jsx'

export default function ToolCallList({ toolCalls }) {
  if (toolCalls.length === 0) return null
  return (
    <section className="reply-section">
      <h4>Tools used</h4>
      {toolCalls.map(({ name, arguments: args, result, error }, index) => (
        <details key={index} className="chip">
          <summary>
            <Icon name="wrench" size={14} />
            <code className="chip-name">{name}</code>
            <span className={error ? 'chip-meta chip-error' : 'chip-meta chip-ok'}>{error ? 'Error' : 'OK'}</span>
          </summary>
          <p>Arguments</p>
          <pre tabIndex={0}>{JSON.stringify(args, null, 2)}</pre>
          <p>{error ? 'Error' : 'Result'}</p>
          <pre tabIndex={0}>{error ? `${error.code}: ${error.message}` : JSON.stringify(result, null, 2)}</pre>
        </details>
      ))}
    </section>
  )
}
