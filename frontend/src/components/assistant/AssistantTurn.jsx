import Badge from '../ui/Badge.jsx'
import ErrorBanner from '../ui/ErrorBanner.jsx'
import ConfirmationCard from './ConfirmationCard.jsx'
import EvidenceList from './EvidenceList.jsx'
import ToolCallList from './ToolCallList.jsx'

const ROUTE_LABELS = {
  kb: 'Knowledge base',
  tool: 'Task tools',
  both: 'Knowledge base and task tools',
  none: 'No source used',
}

const MODE_NOTICES = {
  offline: 'Offline mode: no language model is configured, so replies follow built-in rules.',
  fallback: 'The language model is unavailable, so this is a limited reply.',
}

function Reply({ turn, busy, onResolve }) {
  const { answer, route, evidence, toolCalls, needsConfirmation, mode } = turn.response
  return (
    <>
      <p className="answer">{answer}</p>
      {needsConfirmation && (
        <ConfirmationCard
          task={needsConfirmation.task}
          resolution={turn.resolution}
          busy={busy}
          onResolve={(confirmed) => onResolve(turn, confirmed)}
        />
      )}
      <Badge>{ROUTE_LABELS[route]}</Badge>
      <EvidenceList evidence={evidence} />
      <ToolCallList toolCalls={toolCalls} />
      {MODE_NOTICES[mode] && <p className="hint">{MODE_NOTICES[mode]}</p>}
    </>
  )
}

export default function AssistantTurn({ turn, busy, onRetry, onResolve }) {
  return (
    <li className="turn">
      <p className="user-message">
        <span className="sr-only">You: </span>
        {turn.text}
      </p>
      <div className="reply">
        <span className="sr-only">Assistant: </span>
        {turn.state === 'working' && <p className="working">{turn.label}</p>}
        {turn.state === 'error' && (
          <ErrorBanner message={turn.error.message} onRetry={() => onRetry(turn)} disabled={busy} />
        )}
        {turn.state === 'done' && <Reply turn={turn} busy={busy} onResolve={onResolve} />}
      </div>
    </li>
  )
}
