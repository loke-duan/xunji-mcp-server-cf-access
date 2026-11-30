import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

const bundled = await build({
 stdin: { contents: `export { handleAccessRequest } from './src/access-handler.ts';
 export { createOAuthState } from './src/workers-oauth-utils.ts';`, resolveDir: process.cwd() },
 bundle: true, write: false, format: 'esm', platform: 'node',
});
const { handleAccessRequest, createOAuthState } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const keys = await generateKeyPair('RS256', { extractable: true });
const wrongKeys = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const now = Math.floor(Date.now() / 1000);
const claims = { iss: 'https://access.example/oidc', aud: 'test-client', sub: 'private-user', email: 'private@example.invalid', name: 'Private Name', iat: now, exp: now + 300 };
const sign = (payload = claims, header = {}, key = keys.privateKey) => new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header }).sign(key);

// Every case exercises the real state validation, code exchange and /callback handler.
async function callback(t, token, options = {}) {
 const stored = new Map();
 const kv = { put: async (k, v) => stored.set(k, v), get: async k => stored.get(k), delete: async k => stored.delete(k) };
 const completed = [];
 const env = {
  OAUTH_KV: kv, COOKIE_ENCRYPTION_KEY: 'synthetic-cookie-key',
  ACCESS_CLIENT_ID: 'test-client', ACCESS_CLIENT_SECRET: 'synthetic-client-secret',
  ACCESS_ISSUER: claims.iss, ACCESS_TOKEN_URL: 'https://access.example/token',
  // Isolate the remote JWKS cache across cases.
  ACCESS_JWKS_URL: `https://access.example/keys?case=${crypto.randomUUID()}`,
  OAUTH_PROVIDER: { completeAuthorization: async input => { completed.push(input); return { redirectTo: 'https://client.example/callback?code=synthetic-code' }; } },
  ...options.env,
 };
 const { stateToken } = await createOAuthState({ clientId: 'mcp-client', scope: ['read'] }, kv, env.COOKIE_ENCRYPTION_KEY);
 let jwksCalls = 0;
 t.mock.method(globalThis, 'fetch', async (url, init) => {
  if (String(url) === env.ACCESS_TOKEN_URL) {
   assert.equal(init.redirect, 'manual');
   assert.equal(new URLSearchParams(init.body).get('code_verifier')?.length > 0, true);
   if (options.tokenResponse) return options.tokenResponse();
   return Response.json({ access_token: 'private-access-token', id_token: token });
  }
  assert.equal(String(url), env.ACCESS_JWKS_URL);
  jwksCalls++;
  if (options.jwksResponse) return options.jwksResponse();
  return Response.json({ keys: [jwk] });
 });
 const logs = [];
 for (const method of ['log', 'warn', 'error', 'info', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
 const response = await handleAccessRequest(new Request(`https://worker.example/callback?code=private-code&state=${encodeURIComponent(stateToken)}`), env, {});
 assert.deepEqual(logs, [], 'authentication must not log private data');
 return { response, completed, jwksCalls };
}

for (const [label, patch] of [
 ['string audience', {}], ['array audience', { aud: ['test-client'] }],
 ['multiple audiences with azp', { aud: ['test-client', 'other'], azp: 'test-client' }],
 ['single audience with azp', { azp: 'test-client' }],
 ['optional name', { name: undefined }],
 ['clock tolerance', { exp: now - 10, iat: now + 10, nbf: now + 10 }],
]) {
 test(`callback accepts ${label}`, async t => {
  const { response, completed } = await callback(t, await sign({ ...claims, ...patch }));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://client.example/callback?code=synthetic-code');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].userId, claims.sub);
  assert.equal(completed[0].props.email, claims.email);
  assert.equal(completed[0].props.name, label === 'optional name' ? claims.email : claims.name);
 });
}

const invalidClaims = [
 ['wrong issuer', { iss: 'https://other.example' }], ['missing issuer', { iss: undefined }],
 ['issuer trailing slash', { iss: `${claims.iss}/` }],
 ['wrong audience', { aud: 'other' }], ['missing audience', { aud: undefined }],
 ['wrong array audience', { aud: ['other'] }], ['mixed array audience', { aud: ['test-client', 123], azp: 'test-client' }],
 ['empty array audience', { aud: [] }], ['non-string audience', { aud: 123 }],
 ['missing azp', { aud: ['test-client', 'other'] }],
 ['wrong azp', { aud: ['test-client', 'other'], azp: 'other' }],
 ['wrong single azp', { azp: 'other' }], ['non-string azp', { azp: 123 }],
 ['expired token', { exp: now - 120 }], ['missing exp', { exp: undefined }], ['non-numeric exp', { exp: '9999999999' }],
 ['future nbf', { nbf: now + 120 }], ['non-numeric nbf', { nbf: '0' }],
 ['future iat', { iat: now + 120 }], ['missing iat', { iat: undefined }], ['non-numeric iat', { iat: '0' }],
];
for (const field of ['sub', 'email', 'name']) {
 for (const value of [null, 123, {}, '', '   ', ...(field === 'name' ? [] : [undefined])]) {
  invalidClaims.push([`invalid ${field}: ${JSON.stringify(value)}`, { [field]: value }]);
 }
}

async function rejected(t, token, options) {
 const { response, completed, jwksCalls } = await callback(t, token, options);
 assert.equal(response.status, 400);
 assert.deepEqual(await response.json(), { error: 'invalid_grant', error_description: 'Access authentication failed' });
 assert.deepEqual(completed, [], 'invalid identity must never reach OAuth authorization');
 return jwksCalls;
}
for (const [label, patch] of invalidClaims) {
 test(`callback rejects ${label}`, async t => rejected(t, await sign({ ...claims, ...patch })));
}

test('callback rejects wrong signatures', async t => rejected(t, await sign(claims, {}, wrongKeys.privateKey)));
test('callback rejects unknown kid', async t => rejected(t, await sign(claims, { kid: 'unknown' })));
for (const kid of [undefined, '', 123]) {
 test(`callback rejects invalid kid ${kid}`, async t => {
  assert.equal(await rejected(t, await sign(claims, { kid })), 0);
 });
}
test('callback rejects unsupported algorithm before JWKS lookup', async t => {
 const token = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: 'test-key' }).sign(new Uint8Array(32));
 assert.equal(await rejected(t, token), 0);
});
for (const token of ['private-malformed-token', 'e30.e30.invalid', '', null, 123]) {
 test(`callback safely rejects malformed token ${token}`, async t => rejected(t, token));
}
for (const field of ['ACCESS_ISSUER', 'ACCESS_CLIENT_ID']) {
 test(`callback fails closed without ${field}`, async t => rejected(t, await sign(), { env: { [field]: '' } }));
}
for (const [label, tokenResponse] of [
 ['upstream error', () => new Response('private-upstream-body private@example.invalid', { status: 401 })],
 ['upstream redirect', () => new Response(null, { status: 302, headers: { location: 'https://other.example' } })],
 ['network failure', () => { throw new Error('private-upstream-error'); }],
 ['invalid JSON', () => new Response('private-invalid-json')],
 ['missing access token', () => Response.json({ id_token: 'private-token' })],
 ['non-string access token', () => Response.json({ access_token: 123, id_token: 'private-token' })],
]) {
 test(`callback sanitizes ${label}`, async t => rejected(t, await sign(), { tokenResponse }));
}
for (const [label, jwksResponse] of [
 ['unknown key', () => Response.json({ keys: [] })],
 ['JWKS failure', () => new Response('private-jwks-body', { status: 500 })],
 ['malformed JWKS', () => new Response('private-jwks-data')],
]) {
 test(`callback sanitizes ${label}`, async t => rejected(t, await sign(), { jwksResponse }));
}
