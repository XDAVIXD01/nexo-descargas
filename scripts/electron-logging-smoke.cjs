const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const directory = mkdtempSync(path.join(tmpdir(), 'nexo-ui-log-smoke-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});

async function main() {
  await app.whenReady();
  const { diagnostics } = await import('../dist-electron/logger.js');
  assert.equal(diagnostics.init(path.join(directory, 'logs')), true);
  diagnostics.log('info', 'app.start', { version: 'smoke-test' });
  ipcMain.handle('state:get', () => ({ downloads: [], settings: {
    downloadDirectory: directory, concurrentDownloads: 2, speedLimitKbps: 0, startAutomatically: true
  } }));
  const opened = new Promise(resolve => ipcMain.handle('logs:open', () => {
    diagnostics.log('info', 'logs.open');
    resolve();
  }));
  const window = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../dist-electron/preload.cjs'),
    sandbox: true, contextIsolation: true, nodeIntegration: false
  } });
  try {
    await window.loadFile(path.resolve(__dirname, '../dist/index.html'));
    await window.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 100 && document.querySelector('#all-count')?.textContent !== '0'; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      document.querySelector('#settings-btn').click();
      if (!document.querySelector('#settings-dialog').open) throw new Error('Preferencias no se abrió');
      if (typeof window.nexo.openLogs !== 'function') throw new Error('Falta el acceso del preload');
      document.querySelector('#open-logs').click();
    })()`);
    await Promise.race([opened, new Promise((_, reject) => setTimeout(() => reject(new Error('No se recibió logs:open')), 5000))]);
    const log = readFileSync(path.join(directory, 'logs/nexo.log'), 'utf8');
    assert.ok(log.includes('logs.open'));
    console.log('Preferencias, preload aislado, botón de registros y escritura de log OK');
  } finally {
    window.destroy();
  }
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
