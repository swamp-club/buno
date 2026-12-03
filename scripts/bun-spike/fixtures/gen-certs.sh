#!/usr/bin/env sh
# Regenerates the spike's TLS fixtures: a throwaway CA and a localhost leaf it signs.
# These keys are test-only and intentionally committed. Valid for ~100 years.
set -eu
cd "$(dirname "$0")"
openssl req -x509 -newkey rsa:2048 -nodes -days 36500 \
  -subj "/CN=buno bun-spike test CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -keyout ca-key.pem -out ca.pem
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" \
  -keyout localhost-key.pem -out localhost.csr
cat > localhost.ext <<'EXT'
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1
EXT
openssl x509 -req -in localhost.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial \
  -days 36500 -extfile localhost.ext -out localhost.pem
rm -f localhost.csr localhost.ext ca.srl
