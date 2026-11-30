FROM node:24.1.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24.1.0-alpine
WORKDIR /app
RUN npm install -g tsx
# package.json is required if the container is started with `npm start`,
# and also records "type": "module" for the TypeScript entrypoint.
COPY --chown=node:node package.json ./
COPY --chown=node:node server/ server/
COPY --chown=node:node --from=build /app/dist dist/
USER node
ENV HOST=0.0.0.0
ENV PORT=4173
EXPOSE 4173
CMD ["tsx", "server/prod.ts"]
