# Chromium isolé dans sa propre image, comme runner/ — jamais dans l'image
# Django (cf. CLAUDE.md, contrainte 2 vCPU/16 Go). Image officielle Playwright :
# Node + navigateurs déjà installés, aucun `playwright install` au build.
FROM mcr.microsoft.com/playwright:v1.48.0-jammy

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js app.js ticket.js session.js url-guard.js egress-proxy.js capture-script.js replay.js ai-pilot.js record-pilot.js page-summary.js run-files.js run-outputs.js ./

EXPOSE 4300
CMD ["node", "server.js"]
