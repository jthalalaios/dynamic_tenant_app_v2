/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
  readonly VITE_PORT?: string
  /** Standalone theme for the whole build: doctor | marketplace */
  readonly VITE_APP_THEME?: string
  /** Multi mode: comma separated themes to offer (default: all) */
  readonly VITE_APP_THEMES?: string
  /** Standalone theme per hostname: "clinic.localhost:5173=doctor,market.localhost:5173=marketplace" */
  readonly VITE_THEME_HOSTS?: string
  /** Socket.IO server (live chat), e.g. http://localhost:8081, or "/" for the page's own origin. Without it the chat still works, without live updates */
  readonly VITE_REALTIME_URL?: string
  /** Socket.IO transports, e.g. "websocket" behind a load balancer without sticky sessions (default "websocket,polling") */
  readonly VITE_REALTIME_TRANSPORTS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
