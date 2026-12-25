import { useEffect, useRef, useState } from 'react'
import AssistantPanel from './components/assistant/AssistantPanel.jsx'
import Dashboard from './components/tasks/Dashboard.jsx'
import Icon from './components/ui/Icon.jsx'
import { useAssistant } from './hooks/useAssistant.js'
import { useTasks } from './hooks/useTasks.js'
import { useTheme } from './hooks/useTheme.js'

// Same width as the breakpoint in assistant.css, where the sheet becomes a docked panel.
const DOCKED = window.matchMedia('(min-width: 1080px)')

export default function App() {
  const { theme, toggleTheme } = useTheme()
  const taskList = useTasks()
  const assistant = useAssistant({ onTasksChanged: taskList.refresh })
  const [sheetOpen, setSheetOpen] = useState(false)
  const openerRef = useRef(null)
  const wasOpen = useRef(false)

  useEffect(() => {
    // Without this, widening the window with the sheet open would leave the task list inert.
    const closeSheet = () => setSheetOpen(false)
    DOCKED.addEventListener('change', closeSheet)
    return () => DOCKED.removeEventListener('change', closeSheet)
  }, [])

  // An effect, because the button cannot take focus until its parent is no longer inert.
  useEffect(() => {
    if (wasOpen.current && !sheetOpen) openerRef.current.focus()
    wasOpen.current = sheetOpen
  }, [sheetOpen])

  return (
    <div className="app">
      <div className="workspace" inert={sheetOpen}>
        <header className="app-header">
          <span className="brand">
            <img src="/favicon.svg" alt="" width="28" height="28" />
            Cleanomatics
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={toggleTheme}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
          </button>
          <button ref={openerRef} type="button" className="button assistant-opener" onClick={() => setSheetOpen(true)}>
            <Icon name="chat" />
            Assistant
          </button>
        </header>
        <Dashboard taskList={taskList} />
      </div>
      <AssistantPanel assistant={assistant} open={sheetOpen} onClose={() => setSheetOpen(false)} />
    </div>
  )
}
