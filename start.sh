#!/bin/bash
set -e
mkdir -p /app
cd /app
curl -sSL https://codeload.github.com/beneficioveiculos/ponte-wa-lavinia-publico/tar.gz/refs/heads/main -o /tmp/p.tgz
rm -rf /tmp/src && mkdir -p /tmp/src
tar xzf /tmp/p.tgz -C /tmp/src
cp -rf /tmp/src/ponte-wa-lavinia-publico/. /app/
npm install --omit=dev --no-audit --no-fund
exec node src/index.mjs
