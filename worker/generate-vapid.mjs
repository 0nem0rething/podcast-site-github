// Run once:  node generate-vapid.mjs
// Prints the PUBLIC key (goes in the manager's Stats > Connection) and the PRIVATE key
// (goes in:  npx wrangler secret put VAPID_PRIVATE_JWK). Never commit the private key.
import { webcrypto as c } from 'node:crypto';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const pair = await c.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pub = new Uint8Array(await c.subtle.exportKey('raw', pair.publicKey));
const jwk = await c.subtle.exportKey('jwk', pair.privateKey);
const { kty, crv, x, y, d } = jwk;
console.log('\nPUBLIC key (safe to share):\n' + b64u(pub));
console.log('\nPRIVATE key (secret, paste into wrangler when asked):\n' + JSON.stringify({ kty, crv, x, y, d }) + '\n');
