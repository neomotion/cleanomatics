import Icon from './Icon.jsx'

export default function ErrorBanner({ message, onRetry, disabled }) {
  return (
    <div className="error-banner" role="alert">
      <Icon name="alert" />
      <p>{message}</p>
      {onRetry && (
        <button type="button" className="button button-small" onClick={onRetry} disabled={disabled}>
          Retry
        </button>
      )}
    </div>
  )
}
