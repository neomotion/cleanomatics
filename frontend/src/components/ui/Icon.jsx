function PriorityBars({ level }) {
  return ['M6 19v-4', 'M12 19v-9', 'M18 19V5'].map((bar, index) => (
    <path key={bar} d={bar} strokeWidth="3.5" opacity={index < level ? 1 : 0.3} />
  ))
}

const PATHS = {
  plus: <path d="M12 5v14M5 12h14" />,
  search: <path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4" />,
  eye: <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />,
  edit: <path d="M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  sun: <path d="M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5" />,
  moon: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z" />,
  chat: <path d="M4 5h16v11H10l-4 4v-4H4zM8 9.5h8M8 12.5h5" />,
  send: <path d="M12 19V5M6 11l6-6 6 6" />,
  arrowUp: <path d="M12 19V5M7 10l5-5 5 5" />,
  arrowDown: <path d="M12 5v14M7 14l5 5 5-5" />,
  chevronLeft: <path d="M15 6l-6 6 6 6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  calendar: <path d="M4 6h16v14H4zM4 10.5h16M8 3.5V7M16 3.5V7" />,
  alert: <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5V13M12 16.2v.1" />,
  document: <path d="M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6" />,
  wrench: <path d="M20 7.5a5 5 0 0 1-6.7 4.7L7 18.5a2.1 2.1 0 0 1-3-3l6.3-6.3A5 5 0 0 1 16.5 4l-3 3 .5 3 3 .5z" />,
  pending: <circle cx="12" cy="12" r="8" />,
  in_progress: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8a4 4 0 0 1 0 8z" fill="currentColor" />
    </>
  ),
  completed: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM8.5 12.2l2.5 2.5 4.5-5" />,
  low: <PriorityBars level={1} />,
  medium: <PriorityBars level={2} />,
  high: <PriorityBars level={3} />,
}

export default function Icon({ name, size = 18 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  )
}
