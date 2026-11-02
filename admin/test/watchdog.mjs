// Proceso guardián: si la prueba muere sin poder limpiar (cierre forzado, Esc, corte de la terminal),
// cierra el Worker y Chrome y borra los datos temporales. Uso: watchdog.mjs <pid> <carpeta>
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { killTree } from './harness.mjs';

const CHECK_MS = 500;
const parent = Number(process.argv[2]);
const stateDir = process.argv[3];

// Se relanza y este proceso termina: así el guardián queda fuera del árbol de la prueba y
// sobrevive a un cierre del árbol completo (taskkill /T)
if (process.argv[4] !== '--guardian') {
  spawn(process.execPath, [fileURLToPath(import.meta.url), String(parent), stateDir, '--guardian'], { detached: true, stdio: 'ignore', cwd: os.tmpdir() }).unref();
  process.exit(0);
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const timer = setInterval(() => {
  if (alive(parent)) return;
  clearInterval(timer);
  const pidFile = path.join(stateDir, 'pids.json');
  if (existsSync(pidFile)) {
    try { for (const pid of JSON.parse(readFileSync(pidFile, 'utf8'))) killTree(pid); } catch { /* archivo a medio escribir */ }
  }
  rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(0);
}, CHECK_MS);
