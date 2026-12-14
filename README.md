# office-dashboard (비서실)

Static web dashboard served by GitHub Pages. It talks to the `office-relay`
server with a session token issued after Google login.

- No API keys or secrets in this repository. The shared agent key must never
  be added to the frontend.
- Relay URL and Google client ID (both public values) can be set in
  `config.js` or from the in-app settings panel (browser localStorage).
- Conversation history is kept only in the current tab's `sessionStorage`.
- Replies are polled every 25 seconds and acknowledged after display.

## GitHub Pages

Repository Settings → Pages → Build and deployment:
Source "Deploy from a branch", Branch `main`, folder `/ (root)`.
