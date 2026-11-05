// Proceso guardián: si la prueba muere sin poder limpiar (cierre forzado, Esc, corte de la terminal),
// cierra el Worker y Chrome, borra los datos temporales y lo deja anotado en el registro de la suite.
// Uso: watchdog.mjs <pid> <carpeta> [registro]
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { killTree } from './harness.mjs';

const CHECK_MS = 500;
const parent = Number(process.argv[2]);
const stateDir = process.argv[3];
const guardian = process.argv[4] === '--guardian';
const logFile = guardian ? process.argv[5] : process.argv[4];

// Se relanza y este proceso termina: así el guardián queda fuera del árbol de la prueba y
// sobrevive a un cierre del árbol completo (taskkill /T)
if (!guardian) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), String(parent), stateDir, '--guardian', ...(logFile ? [logFile] : [])], { detached: true, stdio: 'ignore', cwd: os.tmpdir() }).unref();
  process.exit(0);
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const timer = setInterval(() => {
  if (alive(parent)) return;
  clearInterval(timer);
  // Si quedó la lista de procesos, la prueba terminó sin llegar a su propia limpieza
  const pidFile = path.join(stateDir, 'pids.json');
  if (existsSync(pidFile)) {
    let pids = [];
    try { pids = JSON.parse(readFileSync(pidFile, 'utf8')); } catch { /* archivo a medio escribir */ }
    for (const pid of pids) killTree(pid);
    if (logFile) {
      try { appendFileSync(logFile, `guardián ${new Date().toISOString()}: el proceso ${parent} terminó sin hacer su limpieza (cierre abrupto). Procesos cerrados: ${pids.join(', ') || 'ninguno'}\n`); } catch { /* sin registro */ }
    }
  }
  rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(0);
}, CHECK_MS);
