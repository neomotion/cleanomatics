import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  // The backend allows this origin, so fail loudly instead of moving to another port.
  server: { port: 5173, strictPort: true },
})
