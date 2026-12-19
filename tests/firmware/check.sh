#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cc -std=c99 -Wall -Wextra -Werror tests/firmware/register_recovery.c -lcrypto -o "$work/check"
node <<'JS' > "$work/data"
const { generateKeyPairSync, sign } = require('node:crypto');
const vector = require('./tests/register.json');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const request = Buffer.alloc(9);
process.stdout.write(Buffer.concat([
  Buffer.from(vector.key + vector.message + vector.signature, 'hex'),
  Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url'),
  request, sign(null, request, privateKey)
]));
JS
"$work/check" < "$work/data"
