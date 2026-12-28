# Parapull server: the web UI plus a Node server that runs downloads (no CORS or header limits).
FROM node:22-alpine
RUN apk add --no-cache ffmpeg tini
WORKDIR /app
COPY index.html style.css ./
COPY js ./js
COPY server ./server
ARG VERSION=dev
ENV PARAPULL_VERSION=$VERSION PORT=8790 DOWNLOAD_DIR=/downloads WEB_DIR=/app NODE_ENV=production
EXPOSE 8790
USER 568:568
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/server.mjs"]
