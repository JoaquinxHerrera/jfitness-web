// Red de Chrome en las pruebas. Chrome es un programa nativo y la guardia de Node no lo cubre: se
// lo arranca con todo lo externo apuntado a un proxy local inexistente, sin QUIC y sin resolver
// nombres, y al cerrar se revisa su net-log.
//
// Invalida la corrida: un intento TCP a una dirección externa, un envío de datos a una dirección
// externa o un nombre externo resuelto. Se informa aparte, sin invalidar y nunca como "sin intentos":
// los sockets UDP que Chrome conecta a una dirección externa sin enviar nada (su prueba de IPv6) y
// las solicitudes internas de Chrome que no pasaron del proxy local.
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';

// Solo esta máquina: 127.0.0.0/8, ::1 y localhost
export const isLocal = (host) => {
  if (host === undefined || host === null || host === '') return true; // Node usa localhost por omisión
  const name = String(host).replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (name === 'localhost') return true;
  if (net.isIPv4(name)) return name.startsWith('127.');
  if (net.isIPv6(name)) return name === '::1' || /^::ffff:127\./.test(name);
  return false;
};

export const CHROME_NETWORK_ARGS = [
  '--proxy-server=http://127.0.0.1:9', // puerto local cerrado: nada sale por el proxy
  '--proxy-bypass-list=127.0.0.1',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
  '--disable-quic',
  '--disable-component-update',
  '--no-pings',
  '--disable-domain-reliability',
  '--disable-features=NetworkTimeServiceQuerying,OptimizationGuideModelDownloading,SafeBrowsingHashPrefixRealTimeLookups,AutofillServerCommunication',
];

const hostOf = (endpoint) => String(endpoint).replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
const localUrl = (url) => /^(about|data|blob|chrome|devtools|chrome-extension):/.test(url) || (() => {
  try { return isLocal(new URL(url).hostname); } catch { return false; }
})();

// Chrome cierra el JSON al terminar bien; si se cortó, queda una coma final y falta el cierre
function readNetLog(file) {
  const raw = readFileSync(file, 'utf8').trimEnd();
  try { return JSON.parse(raw); } catch { return JSON.parse(`${raw.replace(/,$/, '')}]}`); }
}

// Direcciones IP dentro de un resultado de resolución, en cualquiera de los formatos del net-log
const resolvedAddresses = (params) => {
  const found = [];
  const visit = (value, key) => {
    if (Array.isArray(value)) value.forEach((item) => visit(item, key));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([name, item]) => visit(item, name));
    else if (typeof value === 'string' && /address|endpoint/i.test(key ?? '')) found.push(hostOf(value));
  };
  visit(params?.address_list, 'address_list');
  visit(params?.results, 'results');
  visit(params?.endpoints, 'endpoints');
  return found;
};

export function analyzeNetLog(file) {
  if (!existsSync(file)) return { violations: [`no se encontró el net-log: ${file}`], probes: [], blockedRequests: [] };
  let log;
  try { log = readNetLog(file); } catch (error) { return { violations: [`no se pudo leer el net-log: ${error.message}`], probes: [], blockedRequests: [] }; }
  const types = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([name, value]) => [value, name]));
  const errors = Object.fromEntries(Object.entries(log.constants.netError ?? {}).map(([name, value]) => [value, name]));
  const violations = [];
  const udpExternal = new Map(); // fuente -> dirección externa a la que se conectó
  const sent = new Set(); // fuentes que enviaron datos
  const requests = new Map(); // fuente -> { url, error }
  for (const event of log.events) {
    const type = types[event.type];
    const params = event.params ?? {};
    const source = event.source?.id;
    if ((type === 'TCP_CONNECT_ATTEMPT' || type === 'TCP_CONNECT') && params.address && !isLocal(hostOf(params.address))) {
      violations.push(`intento TCP a ${params.address}`);
    }
    if (type === 'UDP_CONNECT' && params.address && !isLocal(hostOf(params.address))) udpExternal.set(source, params.address);
    if (/BYTES_SENT$|^UDP_SEND/.test(type ?? '')) sent.add(source);
    if (/^HOST_RESOLVER/.test(type ?? '')) {
      for (const address of resolvedAddresses(params)) if (!isLocal(address)) violations.push(`nombre externo resuelto a ${address}`);
    }
    if (type === 'URL_REQUEST_START_JOB' && params.url && !localUrl(params.url)) requests.set(source, { url: params.url.split('?')[0], error: null });
    if (type === 'REQUEST_ALIVE' && event.phase === 2 && requests.has(source)) requests.get(source).error = errors[params.net_error] ?? params.net_error ?? 'sin error';
  }
  const probes = [];
  for (const [source, address] of udpExternal) {
    if (sent.has(source)) violations.push(`datos UDP enviados a ${address}`);
    else probes.push(address);
  }
  return { violations: [...new Set(violations)], probes, blockedRequests: [...requests.values()] };
}
