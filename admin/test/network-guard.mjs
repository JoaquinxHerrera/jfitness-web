// Guardia de red de las pruebas: se carga con --import en cada proceso Node de una corrida (corredor,
// archivos de prueba, Wrangler, miniflare, Puppeteer) y rechaza toda conexión o búsqueda de nombres
// fuera de esta máquina antes de que salga. Cada intento queda anotado en NETWORK_GUARD_LOG; el
// corredor invalida la corrida si hay alguno. No cubre programas nativos (workerd, Chrome): Chrome
// tiene su propio control por net-log y workerd no tiene bloqueo propio.
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocal } from './network-check.mjs';

export const GUARD_URL = import.meta.url;
export const BLOCKED_CODE = 'ERR_RED_BLOQUEADA_POR_LAS_PRUEBAS';
const root = fileURLToPath(new URL('../..', import.meta.url));
const logFile = process.env.NETWORK_GUARD_LOG ?? path.join(root, '.test-logs', 'red-bloqueada.ndjson');

// Los procesos que este lance heredan la guardia
const flag = `--import=${GUARD_URL}`;
if (!(process.env.NODE_OPTIONS ?? '').includes(flag)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${flag}`.trim();
process.env.NETWORK_GUARD_LOG = logFile;

let blocked = 0;
function block(api, host, port) {
  blocked += 1;
  const entry = { time: new Date().toISOString(), pid: process.pid, script: path.basename(process.argv[1] ?? ''), api, host: String(host), port: port === undefined ? undefined : String(port) };
  try {
    mkdirSync(path.dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  } catch { /* el registro no debe impedir el bloqueo */ }
  return Object.assign(new Error(`Conexión externa bloqueada por las pruebas: ${api} ${host}${port === undefined ? '' : `:${port}`}`), { code: BLOCKED_CODE });
}

// net y tls: toda conexión TCP o TLS pasa por Socket.prototype.connect, también la de fetch
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === 'object') {
    if (first.path === undefined && !isLocal(first.host ?? first.hostname)) {
      const error = block('net.connect', first.host ?? first.hostname, first.port);
      process.nextTick(() => this.destroy(error));
      return this;
    }
  } else if (typeof first !== 'string' || /^\d+$/.test(first)) {
    const host = typeof args[1] === 'string' ? args[1] : undefined;
    if (!isLocal(host)) {
      const error = block('net.connect', host, first);
      process.nextTick(() => this.destroy(error));
      return this;
    }
  }
  return connect.apply(this, args);
};

// UDP
for (const method of ['send', 'connect']) {
  const original = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function guardedUdp(...args) {
    const callback = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
    const address = method === 'connect' ? args[1] : args.find((item, index) => index > 0 && typeof item === 'string');
    if (typeof address === 'string' && !isLocal(address)) {
      const error = block(`dgram.${method}`, address, method === 'connect' ? args[0] : undefined);
      if (callback) process.nextTick(() => callback(error));
      else process.nextTick(() => this.emit('error', error));
      return undefined;
    }
    return original.apply(this, args);
  };
}

// DNS: búsquedas de nombres que no son locales
const CALLBACK_METHODS = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'];
for (const target of [dns, dns.Resolver.prototype]) {
  for (const method of CALLBACK_METHODS) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function guardedDns(host, ...rest) {
      if (isLocal(host)) return original.call(this, host, ...rest);
      const callback = rest.findLast((item) => typeof item === 'function');
      const error = block(`dns.${method}`, host);
      if (callback) process.nextTick(() => callback(error));
      return undefined;
    };
  }
}
for (const target of [dns.promises, dns.promises.Resolver.prototype]) {
  for (const method of CALLBACK_METHODS) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function guardedDnsPromise(host, ...rest) {
      return isLocal(host) ? original.call(this, host, ...rest) : Promise.reject(block(`dns.promises.${method}`, host));
    };
  }
}

process.on('exit', () => {
  if (blocked) process.stderr.write(`[red] ${blocked} intento(s) de conexión externa bloqueados. Detalle: ${logFile}\n`);
});
