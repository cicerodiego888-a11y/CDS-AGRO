'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  HOSTS_LOCAIS_ERP,
  invalidarCachesSessao
} = require('../../electron-auditoria-rc3164');

function criarSessaoFake(overrides = {}) {
  const armazenamento = {
    cookies: ['auth-token'],
    localStorage: { token: 'persistente' },
    sessionStorage: { tela: 'vendas' }
  };
  const chamadas = { clearCache: 0, clearCodeCaches: [], clearStorageData: 0 };
  const sessao = {
    async clearCache() { chamadas.clearCache += 1; },
    async clearCodeCaches(options) { chamadas.clearCodeCaches.push(options); },
    async clearStorageData() {
      chamadas.clearStorageData += 1;
      armazenamento.cookies = [];
      armazenamento.localStorage = {};
      armazenamento.sessionStorage = {};
    },
    ...overrides
  };
  return { sessao, chamadas, armazenamento };
}

function criarLoggerFake() {
  return { log() {}, warn() {} };
}

test('RC3.16.4: limpa cache HTTP e cache de código com opções Electron 22 sem tocar no storage', async () => {
  const { sessao, chamadas, armazenamento } = criarSessaoFake();
  const storageAntes = JSON.parse(JSON.stringify(armazenamento));

  const resultado = await invalidarCachesSessao(sessao, criarLoggerFake());

  assert.equal(resultado.sucesso, true);
  assert.equal(resultado.modo, 'ok');
  assert.equal(resultado.clearCache, true);
  assert.equal(resultado.clearCodeCaches, true);
  assert.deepEqual(chamadas.clearCodeCaches, [{ urls: [] }]);
  assert.equal(chamadas.clearStorageData, 0);
  assert.deepEqual(armazenamento, storageAntes);
  assert.equal(resultado.clearStorageData, false);
  assert.equal(resultado.operacoes.armazenamentoPersistente.status, 'preservado');
  assert.equal(resultado.politicaFalha, 'degradado');
});

test('registra falha do cache HTTP e ainda conclui a limpeza do cache de código', async () => {
  const { sessao, chamadas } = criarSessaoFake({
    async clearCache() { chamadas.clearCache += 1; throw new Error('falha HTTP'); }
  });

  const logger = { log() {}, warn() { throw new Error('falha do logger'); } };
  const resultado = await invalidarCachesSessao(sessao, logger);

  assert.equal(resultado.sucesso, false);
  assert.equal(resultado.modo, 'degradado');
  assert.equal(resultado.clearCache, false);
  assert.equal(resultado.clearCodeCaches, true);
  assert.equal(resultado.operacoes.cacheHttp.status, 'falhou');
  assert.equal(resultado.operacoes.cacheHttp.erro, 'falha HTTP');
  assert.equal(resultado.operacoes.cacheCodigo.status, 'concluido');
});

test('registra falha do cache de código sem declarar sucesso geral', async () => {
  const { sessao } = criarSessaoFake({
    async clearCodeCaches() { throw new Error('falha code cache'); }
  });

  const resultado = await invalidarCachesSessao(sessao, criarLoggerFake());

  assert.equal(resultado.sucesso, false);
  assert.equal(resultado.modo, 'degradado');
  assert.equal(resultado.clearCache, true);
  assert.equal(resultado.clearCodeCaches, false);
  assert.equal(resultado.operacoes.cacheCodigo.status, 'falhou');
  assert.equal(resultado.operacoes.cacheCodigo.erro, 'falha code cache');
});

test('preserva os armazenamentos independentes dos hosts 127.0.0.1 e localhost', async () => {
  const { sessao, chamadas, armazenamento } = criarSessaoFake();
  const storageAntes = JSON.parse(JSON.stringify(armazenamento));

  const resultado = await invalidarCachesSessao(sessao, criarLoggerFake());

  assert.deepEqual(HOSTS_LOCAIS_ERP, ['127.0.0.1', 'localhost']);
  assert.deepEqual(resultado.hostsPersistenciaPreservada, ['127.0.0.1', 'localhost']);
  assert.equal(chamadas.clearStorageData, 0);
  assert.deepEqual(armazenamento, storageAntes);
});

test('marca clearCodeCaches ausente como falha e não como sucesso', async () => {
  const { sessao } = criarSessaoFake({ clearCodeCaches: undefined });

  const resultado = await invalidarCachesSessao(sessao, criarLoggerFake());

  assert.equal(resultado.sucesso, false);
  assert.equal(resultado.clearCache, true);
  assert.equal(resultado.clearCodeCaches, false);
  assert.equal(resultado.operacoes.cacheCodigo.status, 'falhou');
  assert.match(resultado.operacoes.cacheCodigo.erro, /indisponível/);
});
