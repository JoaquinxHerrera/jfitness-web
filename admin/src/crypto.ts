// Primitivas de seguridad. Sin dependencias de Workers: también las usan el setup y las pruebas.
// workerd admite como máximo 100.000 iteraciones de PBKDF2.
export const PBKDF2_ITERATIONS = 100_000;

const encoder = new TextEncoder();

export const toHex = (bytes: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

export const randomHex = (size = 32) => toHex(crypto.getRandomValues(new Uint8Array(size)));

export const sha256 = async (value: string) => toHex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));

const hmacKey = (secret: string) =>
  crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export const sign = async (secret: string, value: string) =>
  toHex(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(value)));

// crypto.subtle.verify compara en tiempo constante
export const verifySignature = async (secret: string, value: string, signature: string) =>
  /^[0-9a-f]{64}$/.test(signature) &&
  crypto.subtle.verify('HMAC', await hmacKey(secret), fromHex(signature), encoder.encode(value));

export async function hashPassword(password: string, saltHex: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return toHex(bits);
}

// Compara dos textos sin revelar por tiempo dónde difieren
export async function safeEqual(a: string, b: string) {
  const key = randomHex();
  return verifySignature(key, a, await sign(key, b));
}
