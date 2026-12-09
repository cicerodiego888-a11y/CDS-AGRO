'use strict';

/**
 * RC3.16.4 — Auditoria temporária da camada Electron.
 * Objetivo: evidenciar origem, versão, cache e divergência de pacote (asar).
 */

const fs = require('fs');
const path = require('path');
const { app, session } = require('electron');

const TAG = '[RC3.16.4][ELECTRON-AUDIT]';
const HOSTS_LOCAIS_ERP = Object.freeze(['127.0.0.1', 'localhost']);

const ARQUIVOS_CRITICOS_FRONTEND = [
  'frontend/shared/js/core.js',
  'frontend/erp/index.html',
  'frontend/erp/js/app.js',
  'frontend/erp/js/faturamento.js',
  'frontend/erp/js/pedidos.js',
  'frontend/erp/js/nfe-central.js',
  'frontend/erp/js/nfe-avulsa.js',
  'frontend/erp/js/nfe-operacional.js'
];

function raizApp() {
  return path.join(__dirname);
}

function existeNoPacote(relPosix) {
  const abs = path.join(raizApp(), ...relPosix.split('/'));
  try {
    return fs.existsSync(abs);
  } catch (_) {
    return false;
  }
}

function listarArquivosAusentes() {
  return ARQUIVOS_CRITICOS_FRONTEND.filter((rel) => !existeNoPacote(rel));
}

function metadadosPacote() {
  const pkgPath = path.join(raizApp(), 'package.json');
  let version = 'desconhecida';
  try {
    version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || version;
  } catch (_) {
    /* ignore */
  }

  const execPath = typeof process.execPath === 'string' ? process.execPath : '';
  const resourcesPath = process.resourcesPath || '';
  const rodandoDeAsar = /\.asar/i.test(__dirname) || /\.asar/i.test(resourcesPath);

  return {
    versionErp: version,
    versionElectron: process.versions.electron,
    versionChrome: process.versions.chrome,
    versionNode: process.versions.node,
    rodandoDeAsar,
    dirname: __dirname,
    resourcesPath,
    execPath,
    dbDir: process.env.DB_DIR || null,
    port: process.env.PORT || null
  };
}

function registrarAuditoriaStartup(extra = {}) {
  const meta = { ...metadadosPacote(), ...extra };
  const ausentes = listarArquivosAusentes();
  console.log(TAG, 'startup', JSON.stringify(meta, null, 2));
  console.log(TAG, 'arquivosCriticosAusentes', ausentes);

  if (ausentes.length) {
    console.error(
      TAG,
      'CAUSA PROVÁVEL: pacote Electron (asar/instalador) desatualizado em relação ao código-fonte.',
      'Arquivos ausentes no pacote:',
      ausentes.join(', ')
    );
  }

  return { meta, ausentes };
}

/**
 * Invalida apenas caches HTTP/código da sessão.
 * Política quando falha: MODO DEGRADADO (boot continua), nunca sucesso geral parcial.
 * Não chama clearStorageData — cookies/localStorage/sessionStorage permanecem.
 */
async function invalidarCachesSessao(sessaoInjetada = null, logger = console) {
  let sess = sessaoInjetada;
  let erroSessao = null;
  if (!sess) {
    try {
      sess = session.defaultSession;
    } catch (error) {
      erroSessao = error;
    }
  }

  const resultado = {
    sucesso: false,
    modo: 'pendente',
    clearCache: false,
    clearStorageData: false,
    clearCodeCaches: false,
    hostsPersistenciaPreservada: [...HOSTS_LOCAIS_ERP],
    operacoes: {
      cacheHttp: { status: 'pendente' },
      cacheCodigo: { status: 'pendente', urls: [] },
      armazenamentoPersistente: {
        status: 'preservado',
        motivo: 'clearStorageData não é chamado para preservar autenticação e dados por origem.'
      }
    },
    politicaFalha: 'degradado',
    notaPolitica:
      'Falha em clearCache/clearCodeCaches não bloqueia o boot; o chamador deve tratar modo=degradado e não declarar limpeza OK.'
  };
  const registrarLog = (metodo, ...args) => {
    try {
      if (logger && typeof logger[metodo] === 'function') logger[metodo](...args);
    } catch (_) {
      // Falha de log não deve impedir a tentativa da outra operação de cache.
    }
  };

  try {
    if (erroSessao) throw erroSessao;
    if (!sess || typeof sess.clearCache !== 'function') {
      throw new Error('session.clearCache indisponível.');
    }
    await sess.clearCache();
    resultado.clearCache = true;
    resultado.operacoes.cacheHttp = { status: 'concluido' };
  } catch (err) {
    resultado.operacoes.cacheHttp = {
      status: 'falhou',
      erro: err && err.message ? err.message : String(err)
    };
    registrarLog('warn', TAG, 'clearCache falhou:', resultado.operacoes.cacheHttp.erro);
  }

  try {
    if (erroSessao) throw erroSessao;
    if (!sess || typeof sess.clearCodeCaches !== 'function') {
      throw new Error('session.clearCodeCaches indisponível.');
    }
    // No Electron 22, options é argumento obrigatório; urls vazio limpa os
    // caches de código gerados da sessão, sem limpar storage persistente.
    await sess.clearCodeCaches({ urls: [] });
    resultado.clearCodeCaches = true;
    resultado.operacoes.cacheCodigo.status = 'concluido';
  } catch (err) {
    resultado.operacoes.cacheCodigo.status = 'falhou';
    resultado.operacoes.cacheCodigo.erro = err && err.message ? err.message : String(err);
    registrarLog('warn', TAG, 'clearCodeCaches falhou:', resultado.operacoes.cacheCodigo.erro);
  }

  resultado.sucesso = resultado.clearCache === true && resultado.clearCodeCaches === true;
  resultado.modo = resultado.sucesso ? 'ok' : 'degradado';
  registrarLog('log', TAG, 'cachesInvalidated', resultado);
  if (!resultado.sucesso) {
    registrarLog(
      'warn',
      TAG,
      'MODO DEGRADADO: limpeza de cache incompleta; storage preservado; boot segue sem declarar sucesso de cache.'
    );
  }

  return resultado;
}

function montarScriptAuditoriaRenderer(urlCarregada, meta) {
  const payload = JSON.stringify({
    urlCarregada,
    versionErp: meta.versionErp,
    versionElectron: meta.versionElectron,
    versionChrome: meta.versionChrome,
    versionNode: meta.versionNode,
    rodandoDeAsar: meta.rodandoDeAsar
  });

  return `(function(){
    try {
      var meta = ${payload};
      var snap = {
        meta: meta,
        href: String(location.href || ''),
        origin: String(location.origin || ''),
        pathname: String(location.pathname || ''),
        apiUrl: (typeof window.API_URL === 'string' ? window.API_URL : null),
        temElectronAPI: !!(window.electronAPI),
        tokenPresente: !!(localStorage.getItem('token')),
        localStorageKeys: Object.keys(localStorage || {}),
        sessionStorageKeys: Object.keys(sessionStorage || {}),
        configImplantacao: window.CONFIG_IMPLANTACAO || null,
        recursos: (window.CONFIG_IMPLANTACAO && window.CONFIG_IMPLANTACAO.recursos) || null
      };
      console.log('${TAG} renderer-snapshot', snap);
      window.__CDS_RC3164_AUDIT__ = snap;
    } catch (e) {
      console.error('${TAG} renderer-snapshot-erro', e && e.message ? e.message : e);
    }
  })();`;
}

function anexarAuditoriaNaJanela(browserWindow, urlCarregada, meta) {
  if (!browserWindow || browserWindow.isDestroyed()) return;

  const wc = browserWindow.webContents;

  wc.on('console-message', (_event, level, message, line, sourceId) => {
    if (String(message || '').includes('RC3.16.4') || level >= 2) {
      console.log(TAG, 'console', { level, message, line, sourceId });
    }
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    console.error(TAG, 'did-fail-load', { errorCode, errorDescription, validatedURL });
  });

  const injetar = () => {
    wc.executeJavaScript(montarScriptAuditoriaRenderer(urlCarregada, meta), true).catch((err) => {
      console.warn(TAG, 'falha ao injetar snapshot renderer:', err && err.message ? err.message : err);
    });

    // Segunda leitura após boot do ERP (CONFIG_IMPLANTACAO costuma chegar async).
    setTimeout(() => {
      if (browserWindow.isDestroyed()) return;
      wc.executeJavaScript(montarScriptAuditoriaRenderer(urlCarregada, meta), true).catch(() => {});
    }, 2500);
  };

  wc.on('did-finish-load', injetar);
}

function mensagemPacoteDesatualizado(ausentes) {
  if (!ausentes || !ausentes.length) return null;
  return [
    'RC3.16.4 — Pacote Electron desatualizado.',
    '',
    'O instalador/asar em execução não contém módulos presentes no código-fonte atual.',
    'Isso explica falhas exclusivas no Electron enquanto o navegador (fonte viva) funciona.',
    '',
    'Arquivos ausentes:',
    ...ausentes.map((f) => ` - ${f}`),
    '',
    'Ação: gerar novo instalador com npm run build:erp e reinstalar.'
  ].join('\n');
}

module.exports = {
  TAG,
  HOSTS_LOCAIS_ERP,
  ARQUIVOS_CRITICOS_FRONTEND,
  listarArquivosAusentes,
  metadadosPacote,
  registrarAuditoriaStartup,
  invalidarCachesSessao,
  anexarAuditoriaNaJanela,
  mensagemPacoteDesatualizado
};
