# Runs the TypeScript app directly via Node 24 native type stripping — no build step.
FROM node:24-alpine
WORKDIR /app

# Install only runtime deps (express + @opentelemetry/*); dev deps (tsx, typescript,
# @types, supertest) are not needed because Node strips types at runtime.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src

# Fixtures (/fs routes) and AES payloads are generated at boot by createApp().
EXPOSE 3000
CMD ["node", "--import", "./src/telemetry.ts", "src/server.ts"]
