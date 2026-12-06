const { app, protocol } = require('electron');
const { mkdtempSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const directory = mkdtempSync(path.join(tmpdir(), 'nexo-gofile-policy-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
let pages = 0;
let listings = 0;
let limited = false;
const payload = Buffer.alloc(1000, 97);
const root = 'https://gofile.io/d/folder';

function javascript(body) { return new Response(body, { headers: { 'content-type': 'text/javascript' } }); }
async function waitFor(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('La prueba no alcanzó el estado esperado');
}

async function main() {
  await app.whenReady();
  protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.hostname === 'store.gofile.io') return new Response(payload, { headers: { 'content-length': '1000' } });
    if (url.hostname !== 'gofile.io') return new Response('Unexpected host', { status: 500 });
    if (url.pathname === '/') {
      pages++;
      return new Response('<html><script type="module" src="/js/app.js"></script></html>', { headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/js/app.js') return javascript(`import '/js/accounts/accountService.js';`);
    if (url.pathname === '/js/accounts/accountService.js') return javascript('export const accountsReady = Promise.resolve();');
    if (url.pathname === '/js/accounts/accountStore.js') return javascript(`export const getActiveAccount = () => ({ token: 'fixture-guest' });`);
    if (url.pathname === '/js/services/contents.js') return javascript(`export async function getFolder(token, id) {
      const response = await fetch('https://gofile.io/fixture-api/' + id);
      const result = await response.json();
      if (result.status !== 'ok') throw Object.assign(new Error(result.status), { apiStatus: result.status, httpStatus: response.status });
      return result;
    }`);
    if (url.pathname.startsWith('/fixture-api/')) {
      listings++;
      if (limited) return Response.json({ status: 'error-rateLimit' }, { status: 429 });
      return Response.json({ status: 'ok', metadata: { hasNextPage: false }, data: {
        type: 'folder', id: 'folder', children: Object.fromEntries(['a', 'b', 'c'].map(id => [id, {
          id, type: 'file', name: `${id}.rar`, size: 1000, link: `https://store.gofile.io/${id}`
        }]))
      } });
    }
    return new Response('', { status: 404 });
  });
  const { DownloadManager } = await import('../dist-electron/download-manager.js');
  const { JsonStore } = await import('../dist-electron/store.js');
  const { invalidateGofile } = await import('../dist-electron/gofile.js');
  const store = new JsonStore(path.join(directory, 'state.json'), {
    downloadDirectory: directory, concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically: false
  });
  store.schedule = () => {};
  const manager = new DownloadManager(store);
  assert.equal((await manager.add(root)).added, 3);
  await manager.start(store.downloads[0].id);
  await waitFor(() => store.downloads.every(item => item.status === 'completed'));
  assert.equal(pages, 1);
  assert.equal(listings, 1);
  for (const id of ['a', 'b', 'c']) assert.deepEqual(readFileSync(path.join(directory, `${id}.rar`)), payload);
  limited = true;
  invalidateGofile(root);
  store.downloads.forEach(item => { item.status = 'queued'; });
  await manager.start(store.downloads[0].id);
  await waitFor(() => store.downloads[0].status === 'retrying' && store.downloads[1].waitingForHost);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(pages, 1);
  assert.equal(listings, 2);
  assert.ok(store.downloads[0].retryAt - Date.now() > 110_000);
  assert.equal(store.downloads[1].status, 'queued');
  assert.equal(store.downloads[2].status, 'queued');
  console.log('Electron real: 3 archivos, 1 página y 1 listado; límite 429 compartido sin cascada de peticiones OK');
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
