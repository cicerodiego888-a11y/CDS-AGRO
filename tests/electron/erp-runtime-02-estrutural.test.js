'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');

function ler(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('instrumentação cobre etapas obrigatórias do boot ERP', () => {
  const common = ler('electron-common.js');
  const erp = ler('electron-erp.js');

  assert.match(erp, /entry-point-iniciado|electron-erp\.js iniciado/);
  assert.match(erp, /app\.whenReady iniciado/);
  assert.match(erp, /uncaughtException/);
  assert.match(erp, /unhandledRejection/);
  assert.match(erp, /app\.exit\(1\)|process\.exit\(1\)/);

  for (const etapa of [
    'preparar-chave-tef',
    'preparar-diretorios',
    'auditoria-pacote',
    'limpeza-cache-http',
    'limpeza-cache-codigo',
    'backend-iniciar',
    'backend-listening',
    'BrowserWindow',
    'probe-http-login',
    'loadURL',
    'did-finish-load',
    'did-fail-load'
  ]) {
    assert.match(common, new RegExp(etapa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('chamador examina sucesso da limpeza de cache e declara modo degradado', () => {
  const common = ler('electron-common.js');
  assert.match(common, /invalidarCachesSessao\(/);
  assert.match(common, /caches\.sucesso/);
  assert.match(common, /cache-modo-degradado|modo degradado/);
  assert.match(common, /caches\.modo/);
});

test('helper de cache documenta política degradada e não chama clearStorageData', () => {
  const audit = ler('electron-auditoria-rc3164.js');
  assert.match(audit, /clearCache\(/);
  assert.match(audit, /clearCodeCaches\(\{\s*urls:\s*\[\]\s*\}\)/);
  assert.match(audit, /politicaFalha:\s*'degradado'/);
  assert.match(audit, /modo = resultado\.sucesso \? 'ok' : 'degradado'/);
  assert.doesNotMatch(audit, /sess\.clearStorageData\(/);
  assert.doesNotMatch(audit, /await\s+sess\.clearStorageData/);
});

test('Electron fixado em 22.3.27 no runtime instalado', () => {
  assert.equal(require('electron/package.json').version, '22.3.27');
});
