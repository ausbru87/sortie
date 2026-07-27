FROM node:20-alpine
WORKDIR /app
COPY server.js package.json README.md ./
COPY public ./public
# data/ and exports/ live outside the image; mount data/ as a volume.
VOLUME ["/app/data"]
EXPOSE 4173
ENV PORT=4173 HOST=0.0.0.0
CMD ["node", "server.js"]
