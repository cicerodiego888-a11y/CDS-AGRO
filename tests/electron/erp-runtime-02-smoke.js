'use strict';

/**
 * ELECTRON-ERP-RUNTIME-02 — smoke real Electron 22.3.27 (ERP/PDV).
 * Uso:
 *   node tests/electron/erp-runtime-02-smoke.js erp 3
 *   node tests/electron/erp-runtime-02-smoke.js pdv 1
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const ELECTRON_EXE = require('electron');
const MODULO = String(process.argv[2] || 'erp').toLowerCase();
const REPETICOES = Math.max(1, Number.parseInt(process.argv[3] || '1', 10) || 1);
const ENTRY = MODULO === 'pdv' ? 'electron-pdv.js' : 'electron-erp.js';
const TIMEOUT_MS = Number.parseInt(process.env.CDS_SMOKE_TIMEOUT_MS || '180000', 10);
const OUT_DIR = path.join(ROOT, 'docs', 'auditorias');
const OUT_FILE = path.join(OUT_DIR, `ELECTRON-ERP-RUNTIME-02-smoke-${MODULO}.json`);

function extrairJsonDiag(linha) {
  const idx = linha.indexOf('{');
  if (idx < 0) return null;
  try {
    return JSON.parse(linha.slice(idx));
  } catch (_) {
    return null;
  }
}

function classificarSaida(stdout, stderr) {
  const texto = `${stdout}\n${stderr}`;
  const eventos = [];
  const linhas = texto.split(/\r?\n/);
  for (const linha of linhas) {
    if (!linha.includes('[CDS-ELECTRON-DIAG]') && !linha.includes('[RC3.16.4][ELECTRON-AUDIT]')) continue;
    const json = extrairJsonDiag(linha);
    if (json) eventos.push(json);
  }

  const cacheEvent = eventos.find((e) => e && (e.evento === 'cache-ok' || e.evento === 'cache-modo-degradado'));
  const cacheEtapaHttp = eventos.find((e) => e && (e.evento === 'etapa-fim:limpeza-cache-http' || e.etapa === 'limpeza-cache-http'));
  const cacheEtapaCodigo = eventos.find((e) => e && (e.evento === 'etapa-fim:limpeza-cache-codigo' || e.etapa === 'limpeza-cache-codigo'));

  const didFinish = eventos.some((e) => e && (e.evento === 'did-finish-load' || String(e.evento || '').includes('did-finish-load')))
    || /"evento":"did-finish-load"/.test(texto)
    || /etapa-fim:did-finish-load/.test(texto);
  const didFail = eventos.some((e) => e && (e.evento === 'did-fail-load' || String(e.evento || '').includes('did-fail-load')))
    || /etapa-fim:did-fail-load/.test(texto);
  const probe = eventos.find((e) => e && (e.evento === 'etapa-fim:probe-http-login' || e.etapa === 'probe-http-login'));
  const loadUrl = eventos.find((e) => e && e.url && String(e.url).includes('/login'))
    || (() => {
      const m = texto.match(/(http:\/\/127\.0\.0\.1:\d+\/login[^\s"'\\]*)/);
      return m ? { url: m[1] } : null;
    })();

  const clearCacheOk = (cacheEvent && cacheEvent.clearCache === true)
    || (cacheEtapaHttp && cacheEtapaHttp.ok === true)
    || /"clearCache":true/.test(texto)
    || /"status":"concluido"[^\n]*cacheHttp|cacheHttp[^\n]*"status":"concluido"/.test(texto)
    || /etapa-fim:limpeza-cache-http[\s\S]{0,200}"ok":true/.test(texto);
  const clearCodeOk = (cacheEvent && cacheEvent.clearCodeCaches === true)
    || (cacheEtapaCodigo && cacheEtapaCodigo.ok === true)
    || /"clearCodeCaches":true/.test(texto)
    || /etapa-fim:limpeza-cache-codigo[\s\S]{0,200}"ok":true/.test(texto);
  const storagePreservado = (cacheEvent && cacheEvent.clearStorageData === false)
    || /"clearStorageData":false/.test(texto)
    || /armazenamentoPersistente[\s\S]{0,80}preservado/.test(texto)
    || /clearStorageData não é chamado/.test(texto);

  return {
    didFinishLoad: didFinish,
    didFailLoad: didFail && !didFinish,
    url: loadUrl && loadUrl.url ? loadUrl.url : null,
    probe,
    cache: {
      clearCache: clearCacheOk,
      clearCodeCaches: clearCodeOk,
      storagePreservado,
      modo: cacheEvent && cacheEvent.modo ? cacheEvent.modo : null,
      sucesso: cacheEvent
        ? cacheEvent.sucesso === true
        : (clearCacheOk && clearCodeOk)
    },
    eventos: eventos.slice(-40),
    cacheEvento: cacheEvent || null
  };
}

function executarUmaVez(indice) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      CDS_ELECTRON_SMOKE_AUTOQUIT: '1',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(ELECTRON_EXE, [path.join(ROOT, ENTRY), '--cds-forcar-local'], {
      cwd: ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let finalizado = false;

    const timer = setTimeout(() => {
      if (finalizado) return;
      finalizado = true;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
        } else {
          child.kill('SIGKILL');
        }
      } catch (_) { /* ignore */ }
      resolve({
        indice,
        ok: false,
        exitCode: null,
        timedOut: true,
        classificacao: classificarSaida(stdout, stderr),
        stdoutTail: stdout.slice(-8000),
        stderrTail: stderr.slice(-16000)
      });
    }, TIMEOUT_MS);

    const logPath = path.join(OUT_DIR, `ELECTRON-ERP-RUNTIME-02-smoke-${MODULO}-${indice}.log`);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const appendLog = (chunk) => {
      try { fs.appendFileSync(logPath, chunk, 'utf8'); } catch (_) { /* ignore */ }
    };
    child.stdout.on('data', (buf) => {
      const textoChunk = buf.toString('utf8');
      stdout += textoChunk;
      appendLog(textoChunk);
    });
    child.stderr.on('data', (buf) => {
      const textoChunk = buf.toString('utf8');
      stderr += textoChunk;
      appendLog(textoChunk);
      if (/\[CDS-ELECTRON-DIAG\]|HTTP LISTENING|did-finish-load|did-fail-load|ERR_FAILED/.test(textoChunk)) {
        process.stderr.write(textoChunk);
      }
    });

    child.on('error', (error) => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(timer);
      resolve({
        indice,
        ok: false,
        exitCode: null,
        timedOut: false,
        erroSpawn: error.message,
        classificacao: classificarSaida(stdout, stderr),
        stdoutTail: stdout.slice(-4000),
        stderrTail: stderr.slice(-8000)
      });
    });

    child.on('close', (code) => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(timer);
      const classificacao = classificarSaida(stdout, stderr);
      const ok = code === 0
        && classificacao.didFinishLoad
        && !classificacao.didFailLoad
        && classificacao.cache.clearCache
        && classificacao.cache.clearCodeCaches
        && classificacao.cache.storagePreservado;
      resolve({
        indice,
        ok,
        exitCode: code,
        timedOut: false,
        electron: require('electron/package.json').version,
        classificacao,
        stdoutTail: stdout.slice(-4000),
        stderrTail: stderr.slice(-8000)
      });
    });
  });
}

async function main() {
  if (!['erp', 'pdv'].includes(MODULO)) {
    console.error('Módulo inválido. Use erp ou pdv.');
    process.exit(2);
  }
  if (!fs.existsSync(ELECTRON_EXE) && typeof ELECTRON_EXE !== 'string') {
    console.error('Electron não encontrado.');
    process.exit(2);
  }

  const versaoElectron = require('electron/package.json').version;
  const resultados = [];
  for (let i = 1; i <= REPETICOES; i += 1) {
    console.error(`[SMOKE] ${MODULO} execução ${i}/${REPETICOES} (Electron ${versaoElectron})`);
    // eslint-disable-next-line no-await-in-loop
    const r = await executarUmaVez(i);
    resultados.push(r);
    console.error(`[SMOKE] ${MODULO}#${i} ok=${r.ok} exit=${r.exitCode} finish=${r.classificacao.didFinishLoad} fail=${r.classificacao.didFailLoad} url=${r.classificacao.url || '-'}`);
    if (!r.ok) break;
  }

  const relatorio = {
    sprint: 'ELECTRON-ERP-RUNTIME-02',
    modulo: MODULO,
    electron: versaoElectron,
    repeticoesPedidas: REPETICOES,
    repeticoesExecutadas: resultados.length,
    aprovado: resultados.length === REPETICOES && resultados.every((r) => r.ok),
    resultados,
    geradoEm: new Date().toISOString()
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(relatorio, null, 2), 'utf8');
  console.log(JSON.stringify({
    aprovado: relatorio.aprovado,
    arquivo: OUT_FILE,
    resumo: resultados.map((r) => ({
      i: r.indice,
      ok: r.ok,
      exit: r.exitCode,
      url: r.classificacao.url,
      cache: r.classificacao.cache
    }))
  }, null, 2));

  process.exit(relatorio.aprovado ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
