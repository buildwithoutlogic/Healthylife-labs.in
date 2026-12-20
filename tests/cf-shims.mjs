// Loaded with `node --import ./tests/cf-shims.mjs` by `npm test` and `npm run dev:node`.
// `cloudflare:sockets` exists only inside the Workers runtime; src/lib/notify.js imports it through
// worker-mailer. In plain Node it is replaced by a stand-in whose connect() always fails, so local
// runs never send real email and the "SMTP unreachable" path can be tested.
import { register } from 'node:module';

const stub = 'export function connect() { throw new Error("cloudflare:sockets is not available outside the Workers runtime"); }';
const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:sockets') {
    return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
  }
  return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(hooks));
