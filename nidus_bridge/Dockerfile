# Node 22 has everything the bridge needs built in, so the image is Node and one file.
FROM node:22-alpine
WORKDIR /app
COPY nidus-bridge.mjs /app/nidus-bridge.mjs
CMD ["node", "/app/nidus-bridge.mjs"]
