process.env.CDS_APP_MODULO = 'erp';

const { app } = require('electron');
const { iniciarAplicacaoElectron } = require('./electron-common');

const prefixoDiagnostico = '[CDS-ELECTRON-DIAG]';
const bootInicioMs = Date.now();

function registrarDiagnostico(evento, dados = {}) {
  const payload = {
    evento,
    timestamp: new Date().toISOString(),
    pid: process.pid,
    desdeInicioMs: Date.now() - bootInicioMs,
    ...dados
  };
  console.error(`${prefixoDiagnostico} ${evento}`);
  console.error(`${prefixoDiagnostico} ${JSON.stringify(payload)}`);
}

function descreverErro(erro) {
  if (erro instanceof Error) {
    return { mensagem: erro.message, stack: erro.stack || null, codigo: erro.code || null };
  }
  return { mensagem: String(erro), stack: null, codigo: null };
}

function encerrarPorFalhaFatal(origem, erro) {
  registrarDiagnostico(origem, {
    fatal: true,
    exitCode: 1,
    ...descreverErro(erro)
  });
  // Listener presente remove o crash padrão do Node — reafirmamos saída fatal.
  process.exitCode = 1;
  try {
    if (app && typeof app.exit === 'function') {
      app.exit(1);
      return;
    }
  } catch (_) {
    /* fallback abaixo */
  }
  process.exit(1);
}

process.on('beforeExit', (code) => {
  registrarDiagnostico('beforeExit', { exitCode: code, mensagem: 'event loop esvaziou' });
});

process.on('exit', (code) => {
  registrarDiagnostico('exit', { exitCode: code, mensagem: 'processo encerrando' });
});

process.on('uncaughtException', (erro) => {
  encerrarPorFalhaFatal('uncaughtException', erro);
});

process.on('unhandledRejection', (motivo) => {
  encerrarPorFalhaFatal('unhandledRejection', motivo);
});

registrarDiagnostico('entry-point-iniciado', {
  cwd: process.cwd(),
  dirname: __dirname,
  argv: process.argv,
  NODE_ENV: process.env.NODE_ENV || null,
  PORT: process.env.PORT || null,
  electron: process.versions.electron || null
});

const whenReadyOriginal = app.whenReady.bind(app);
app.whenReady = (...args) => {
  registrarDiagnostico('app.whenReady iniciado');
  const inicio = Date.now();
  return whenReadyOriginal(...args).then((resultado) => {
    registrarDiagnostico('app.whenReady concluído', { duracaoMs: Date.now() - inicio });
    return resultado;
  });
};

app.on('browser-window-created', (_event, window) => {
  registrarDiagnostico('BrowserWindow criado', {
    urlInicial: window.webContents.getURL() || null,
    id: window.id
  });

  const loadURLOriginal = window.loadURL.bind(window);
  window.loadURL = (url, options) => {
    registrarDiagnostico('loadURL utilizado', { url });
    return loadURLOriginal(url, options);
  };

  const loadFileOriginal = window.loadFile.bind(window);
  window.loadFile = (filePath, options) => {
    registrarDiagnostico('loadFile utilizado', { filePath });
    return loadFileOriginal(filePath, options);
  };

  window.webContents.on('did-finish-load', () => {
    const url = window.webContents.getURL();
    registrarDiagnostico('did-finish-load', { url, ok: true });
  });

  window.webContents.on('did-fail-load', (_loadEvent, errorCode, errorDescription, validatedURL, isMainFrame) => {
    registrarDiagnostico('did-fail-load', {
      errorCode,
      errorDescription,
      url: validatedURL,
      isMainFrame,
      mensagem: errorDescription,
      ok: false
    });
  });

  window.webContents.on('render-process-gone', (_goneEvent, details) => {
    registrarDiagnostico('render-process-gone', {
      mensagem: details && details.reason ? String(details.reason) : 'render-process-gone',
      details
    });
  });

  window.on('closed', () => {
    registrarDiagnostico('BrowserWindow closed', { mensagem: 'janela fechada' });
  });
});

iniciarAplicacaoElectron({
  tituloJanela: 'CDS Sistemas - Plataforma Inteligente de Gestão',
  modulo: 'erp'
});
