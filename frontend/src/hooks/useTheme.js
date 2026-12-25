import { useEffect, useState, useSyncExternalStore } from 'react'

const STORAGE_KEY = 'theme'
const systemDark = window.matchMedia('(prefers-color-scheme: dark)')

function subscribe(onChange) {
  systemDark.addEventListener('change', onChange)
  return () => systemDark.removeEventListener('change', onChange)
}

export function useTheme() {
  const system = useSyncExternalStore(subscribe, () => (systemDark.matches ? 'dark' : 'light'))
  const [chosen, setChosen] = useState(() => localStorage.getItem(STORAGE_KEY))
  const theme = chosen ?? system

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    // Choosing what the system already uses means "follow the system" again.
    if (next === system) {
      localStorage.removeItem(STORAGE_KEY)
      setChosen(null)
    } else {
      localStorage.setItem(STORAGE_KEY, next)
      setChosen(next)
    }
  }

  return { theme, toggleTheme }
}
