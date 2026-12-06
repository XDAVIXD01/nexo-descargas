const { app, session } = require('electron');
const { createServer } = require('node:http');
const { mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const directory = mkdtempSync(path.join(tmpdir(), 'nexo-retry-smoke-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
const payload = Buffer.from(Uint8Array.from({ length: 1024 * 1024 }, (_, index) => index % 251));
const prefixSize = 128 * 1024;
let base;
let requests = 0;
let pages = 0;
let resumedFrom;
const order = [];
const server = createServer((request, response) => {
  if (request.url === '/page-next') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<title>next.bin</title><a class="download-link" href="${base}/payload-next">Download</a>`);
    return;
  }
  if (request.url === '/payload-next') {
    order.push('next');
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
    response.end(payload);
    return;
  }
  if (request.url === '/page') {
    pages++;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<title>fixture.bin</title><a class="download-link" href="${base}/payload">Download</a>`);
    return;
  }
  requests++;
  order.push('first');
  if (requests === 1) {
    response.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream' });
    response.flushHeaders();
    response.write(payload.subarray(0, prefixSize));
    setTimeout(() => response.destroy(), 100);
  } else {
    resumedFrom = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1]);
    if (resumedFrom !== prefixSize) {
      response.writeHead(400);
      response.end();
      return;
    }
    response.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': payload.length - resumedFrom, 'content-range': `bytes ${resumedFrom}-${payload.length - 1}/${payload.length}` });
    response.end(payload.subarray(resumedFrom));
  }
});

async function main() {
  await app.whenReady();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://lolaup.com/nexo-retry-test/*'] }, (details, callback) => callback({ redirectURL: `${base}/${details.url.endsWith('/next') ? 'page-next' : 'page'}` }));
  const { DownloadManager } = await import('../dist-electron/download-manager.js');
  const { JsonStore } = await import('../dist-electron/store.js');
  const { diagnostics } = await import('../dist-electron/logger.js');
  diagnostics.init(path.join(directory, 'logs'));
  const store = new JsonStore(path.join(directory, 'state.json'), {
    downloadDirectory: directory, concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically: false
  });
  store.schedule = () => {};
  store.downloads.push({ id: 'retry-smoke', sourceUrl: 'https://lolaup.com/nexo-retry-test/file', name: 'fixture.bin', host: 'LolaUp', status: 'queued', downloadedBytes: 0, speed: 0, addedAt: Date.now() });
  store.downloads.push({ id: 'next-smoke', sourceUrl: 'https://lolaup.com/nexo-retry-test/next', name: 'next.bin', host: 'LolaUp', status: 'queued', downloadedBytes: 0, speed: 0, addedAt: Date.now() });
  const manager = new DownloadManager(store);
  const completed = new Promise((resolve, reject) => manager.on('changed', state => {
    if (state.downloads.every(item => item.status === 'completed')) resolve();
    if (state.downloads.some(item => item.status === 'error')) reject(new Error(state.downloads.find(item => item.status === 'error').error));
  }));
  await manager.start('retry-smoke');
  await Promise.race([completed, new Promise((_, reject) => setTimeout(() => reject(new Error('El reintento no terminó')), 12000))]);
  assert.equal(requests, 2);
  assert.equal(pages, 2);
  assert.equal(resumedFrom, prefixSize);
  assert.deepEqual(readFileSync(path.join(directory, 'fixture.bin')), payload);
  assert.deepEqual(readFileSync(path.join(directory, 'next.bin')), payload);
  assert.deepEqual(order, ['first', 'first', 'next']);
  assert.ok(readFileSync(path.join(directory, 'logs/nexo.log'), 'utf8').includes('download.retry.scheduled'));
  console.log('Electron real: corte, reanudación antes del siguiente archivo, Range y contenido idéntico OK');
}

main().then(() => server.close(() => app.exit(0))).catch(error => { console.error(error); server.close(() => app.exit(1)); });
