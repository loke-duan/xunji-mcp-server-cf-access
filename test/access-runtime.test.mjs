import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('Access callback verifies remote JWKS and signed ID Tokens inside Workers', async () => {
 const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
 const jwk = { ...await exportJWK(publicKey), kid: 'runtime-key', alg: 'RS256' };
 const now = Math.floor(Date.now() / 1000);
 const token = await new SignJWT({ iss: 'https://access.example', aud: 'runtime-client', sub: 'runtime-user', email: 'runtime@example.invalid', iat: now, exp: now + 300 })
  .setProtectedHeader({ alg: 'RS256', kid: 'runtime-key' }).sign(privateKey);
 const bundled = await build({
  stdin: { resolveDir: process.cwd(), contents: `
   import { handleAccessRequest } from './src/access-handler.ts';
   import { createOAuthState } from './src/workers-oauth-utils.ts';
   export default { async fetch(request, env) {
    const values = new Map();
    const kv = { put: async (k,v) => values.set(k,v), get: async k => values.get(k), delete: async k => values.delete(k) };
    env = { ...env, OAUTH_KV: kv, OAUTH_PROVIDER: { completeAuthorization: async input => {
     if (input.userId !== 'runtime-user' || input.props.email !== 'runtime@example.invalid') throw new Error('Invalid identity');
     return { redirectTo: 'https://client.example/callback' };
    } } };
    const { stateToken } = await createOAuthState({ clientId: 'mcp-client', scope: [] }, kv, env.COOKIE_ENCRYPTION_KEY);
    return handleAccessRequest(new Request('https://worker.example/callback?code=runtime-code&state=' + encodeURIComponent(stateToken)), env, {});
   } };` },
  bundle: true, write: false, format: 'esm', platform: 'neutral',
 });
 let exchanges = 0;
 let jwksCalls = 0;
 const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundled.outputFiles[0].text,
  compatibilityDate: '2026-03-10', compatibilityFlags: ['nodejs_compat'],
  bindings: { ACCESS_CLIENT_ID: 'runtime-client', ACCESS_CLIENT_SECRET: 'synthetic-secret', ACCESS_ISSUER: 'https://access.example', ACCESS_TOKEN_URL: 'https://access.example/token', ACCESS_JWKS_URL: 'https://access.example/keys', COOKIE_ENCRYPTION_KEY: 'synthetic-cookie-key' },
  outboundService: async request => {
   if (request.url === 'https://access.example/token') {
    exchanges++;
    return Response.json({ access_token: 'synthetic-access-token', id_token: token });
   }
   assert.equal(request.url, 'https://access.example/keys');
   jwksCalls++;
   return Response.json({ keys: [jwk] });
  },
 }));
 try {
  for (let i = 0; i < 2; i++) {
   const response = await mf.dispatchFetch('https://worker.example', { redirect: 'manual' });
   assert.equal(response.status, 302);
   assert.equal(response.headers.get('location'), 'https://client.example/callback');
  }
  assert.equal(exchanges, 2);
  assert.equal(jwksCalls, 1, 'remote JWKS should be reused from cache');
 } finally {
  await mf.dispose();
 }
});
