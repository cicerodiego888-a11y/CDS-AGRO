const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, safeStorage } = require('electron');

const MODULO_ELECTRON = process.env.CDS_APP_MODULO;
if (!['erp', 'pdv'].includes(MODULO_ELECTRON)) {
  const error = new Error('CDS_APP_MODULO deve ser explicitamente erp ou pdv.');
  error.code = 'TEF_MODULO_INVALIDO';
  throw error;
}

// Propaga gate financeiro User→Process no boot (terminais antigos ficam com Process=0).
try {
  const {
    sincronizarGateFinanceiroDoUsuario
  } = require('./backend/services/tef/destaxa/destaxaGateEnvBootstrap');
  const syncGate = sincronizarGateFinanceiroDoUsuario();
  if (syncGate.aplicado) {
    console.info('[TEF] Gate financeiro sincronizado do User:', {
      antes: syncGate.antes,
      depois: syncGate.depois
    });
  }
} catch (erroSyncGate) {
  console.warn('[TEF] Falha ao sincronizar gate financeiro do User:', erroSyncGate.message);
}

delete process.env.TEF_ENCRYPTION_KEY;

const {
  configurarPerfilTef,
  finalizarContextoFirstInstall
} = require('./backend/services/tef/tefCryptoProfileProvisioner');
let contextoPerfilTef = null;
let erroContextoPerfilTef = null;
/** Evita provisionar/exibir diálogo TEF duas vezes no mesmo boot (whenReady + backend). */
let resultadoProvisionamentoChaveTef = null;
try {
  contextoPerfilTef = configurarPerfilTef({
    app,
    modulo: MODULO_ELECTRON,
    sourceLocalStatePath: process.env.CDS_TEF_LOCAL_STATE_SOURCE
  });
  console.info('[TEF] Contexto criptográfico do perfil validado:', {
    modulo: contextoPerfilTef.modulo,
    userDataPath: contextoPerfilTef.userDataPath,
    localStateSha256: contextoPerfilTef.localStateSha256,
    localStateInstalado: contextoPerfilTef.localStateInstalado,
    modo: contextoPerfilTef.modo || null,
    roteamento: contextoPerfilTef.roteamento || null,
    firstInstallPendente: contextoPerfilTef.firstInstallPendente === true
  });
} catch (error) {
  delete process.env.TEF_ENCRYPTION_KEY;
  erroContextoPerfilTef = error;
  console.error('[TEF] Falha no contexto criptográfico do perfil:', {
    modulo: MODULO_ELECTRON,
    etapa: error.etapa || 'contexto-criptografico',
    codigo: error.code || 'TEF_CONTEXTO_PERFIL_CONFIGURACAO_FALHOU'
  });
}

const { resolverIconeJanela } = require('./electron-icon');
const { provisionarChaveTef } = require('./backend/services/tef/tefSigningKeyProvisioner');
const { configurarAberturaJanelas, registrarIpcAbrirModulo, registrarIpcForcarReflow, registrarIpcAbrirComprovante, registrarIpcImprimirRelatorioHtml, registrarJanelaPrincipalComoModulo, nomeImpressoraTermicaValido, enriquecerHtmlImpressaoTermica } = require('./electron-janelas-modulo');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const { tratarFalhaConexaoRemota, aplicarRecuperacaoModoLocal } = require('./electron-rede-recuperacao');
const { iniciarConexaoClienteRemoto, confirmarModoLocalEmergencia } = require('./electron-rede-cliente');
const {
  definirSessaoClienteRemoto,
  obterSessaoClienteRemoto,
  estaEmSessaoClienteRemoto
} = require('./electron-sessao-rede');
const {
  registrarAuditoriaStartup,
  invalidarCachesSessao,
  anexarAuditoriaNaJanela,
  mensagemPacoteDesatualizado,
  metadadosPacote
} = require('./electron-auditoria-rc3164');
const {
  garantirIntegridadeOuAbortar,
  registrarHandlersDiagnostico,
  coletarDiagnostico
} = require('./electron-diagnostico');

process.env.DB_DIR = process.env.DB_DIR || path.join(
  process.env.PROGRAMDATA || 'C:\\ProgramData',
  'MercantilFiscal',
  'dados'
);

const CDS_BOOT_DIAG = '[CDS-ELECTRON-DIAG]';
const bootMarcas = new Map();
const bootTimeline = [];

function descreverErroBoot(erro) {
  if (!erro) return null;
  if (erro instanceof Error) {
    return { mensagem: erro.message, codigo: erro.code || null };
  }
  return { mensagem: String(erro), codigo: null };
}

function registrarEtapaBoot(evento, dados = {}) {
  const payload = {
    evento,
    timestamp: new Date().toISOString(),
    pid: process.pid,
    modulo: process.env.CDS_APP_MODULO || null,
    ...dados
  };
  console.error(`${CDS_BOOT_DIAG} ${evento}`);
  console.error(`${CDS_BOOT_DIAG} ${JSON.stringify(payload)}`);
  return payload;
}

function iniciarEtapaBoot(etapa, extra = {}) {
  bootMarcas.set(etapa, Date.now());
  return registrarEtapaBoot(`etapa-inicio:${etapa}`, { etapa, ...extra });
}

function concluirEtapaBoot(etapa, { erro = null, ...extra } = {}) {
  const inicio = bootMarcas.has(etapa) ? bootMarcas.get(etapa) : Date.now();
  const duracaoMs = Date.now() - inicio;
  const registro = {
    etapa,
    duracaoMs,
    ok: !erro,
    erro: descreverErroBoot(erro),
    ...extra
  };
  bootTimeline.push(registro);
  registrarEtapaBoot(`etapa-fim:${etapa}`, registro);
  return registro;
}

function probeHttpLocal(pathname, porta, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const url = `http://127.0.0.1:${porta}${pathname}`;
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 500,
        url,
        statusCode: res.statusCode,
        erro: null
      });
    });
    req.on('error', (error) => {
      resolve({
        ok: false,
        url,
        statusCode: null,
        erro: error && error.message ? error.message : String(error)
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, url, statusCode: null, erro: 'timeout' });
    });
  });
}

function talvezEncerrarSmokeComum(resultado) {
  if (String(process.env.CDS_ELECTRON_SMOKE_AUTOQUIT || '').trim() !== '1') return;
  registrarEtapaBoot('smoke-autoquit', resultado || {});
  setTimeout(() => {
    const codigo = resultado && resultado.ok ? 0 : 1;
    try {
      app.exit(codigo);
    } catch (_) {
      process.exit(codigo);
    }
  }, 750);
}

let mainWindow;
let appModuloAtual = 'erp';

// Registrar handlers IPC globalmente (antes de criar a janela)
ipcMain.removeHandler('listar-impressoras');
ipcMain.handle('listar-impressoras', async (event) => {
  try {
    console.log('[IPC] listar-impressoras chamado');
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      console.error('[IPC] Não foi possível obter a janela do evento');
      return [];
    }
    const impressoras = await win.webContents.getPrintersAsync();
    console.log('[IPC] Impressoras encontradas:', impressoras.length);
    return impressoras.map(imp => ({
      name: imp.name,
      description: imp.description,
      status: imp.status,
      isDefault: imp.isDefault
    }));
  } catch (error) {
    console.error('[IPC] Erro ao listar impressoras:', error);
    return [];
  }
});

ipcMain.removeHandler('gerar-codigo-barras-etiqueta');
ipcMain.handle('gerar-codigo-barras-etiqueta', async (_event, codigoBarras) => {
  try {
    const { gerarSvgCodigoBarras } = require('./backend/services/produto/gerarSvgCodigoBarras');
    return { sucesso: true, svg: gerarSvgCodigoBarras(codigoBarras) };
  } catch (error) {
    return { sucesso: false, erro: error.message || 'Falha ao gerar código de barras.' };
  }
});

ipcMain.removeHandler('selecionar-pasta-backup');
ipcMain.handle('selecionar-pasta-backup', async (event) => {
  const { selecionarPastaBackup: abrirSeletorPasta } = require('./backend/services/electronDialogoService');
  console.log('[IPC] selecionar-pasta-backup invocado');
  const resultado = abrirSeletorPasta(event);
  return resultado || { sucesso: false, cancelado: true };
});

// RC3.5.1 — Portal Nacional da NF-e (handlers IPC centralizados)
const { registrarPortalNfeHandlers } = require('./electron-registrar-portal-nfe');
registrarPortalNfeHandlers(ipcMain, () => mainWindow);

ipcMain.removeHandler('rede-obter-modo-estacao');
ipcMain.handle('rede-obter-modo-estacao', async () => {
  const sessao = obterSessaoClienteRemoto();
  if (sessao) {
    return sessao;
  }

  const configService = require('./backend/services/configuracaoService');
  return configService.obterModoEstacaoLocal();
});

ipcMain.removeHandler('rede-esta-em-modo-cliente');
ipcMain.handle('rede-esta-em-modo-cliente', async () => estaEmSessaoClienteRemoto());

ipcMain.removeHandler('rede-obter-hostname');
ipcMain.handle('rede-obter-hostname', async () => os.hostname());

ipcMain.removeHandler('rede-voltar-modo-local');
ipcMain.handle('rede-voltar-modo-local', async () => {
  const confirmacao = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Cancelar', 'Voltar ao servidor local'],
    defaultId: 1,
    cancelId: 0,
    title: 'Sair do modo cliente',
    message: 'Voltar para o servidor local?',
    detail: 'O sistema será reiniciado neste computador com o backend local. A conexão com o servidor remoto será desativada nesta estação.'
  });

  if (confirmacao.response !== 1) {
    return { sucesso: false, cancelado: true };
  }

  try {
    const configService = require('./backend/services/configuracaoService');
    configService.voltarModoLocalEstacao();
    app.relaunch();
    app.exit(0);
    return { sucesso: true };
  } catch (error) {
    console.error('Erro ao voltar ao modo local:', error);
    return { sucesso: false, erro: error.message };
  }
});

ipcMain.removeHandler('rede-salvar-modo-estacao');
ipcMain.handle('rede-salvar-modo-estacao', async (_event, body = {}) => {
  try {
    const configService = require('./backend/services/configuracaoService');
    const modoAnterior = configService.getModoRedeElectron().modo;
    const modoNovo = String(body.modo || 'local').trim().toLowerCase() === 'cliente' ? 'cliente' : 'local';

    configService.salvarModoEstacaoLocal({
      modo: modoNovo,
      ipServidor: body.ipServidor,
      porta: body.porta
    });

    if (modoAnterior !== modoNovo) {
      const titulo = modoNovo === 'local' ? 'Usar servidor local' : 'Conectar como cliente';
      const mensagem = modoNovo === 'local'
        ? 'O sistema será reiniciado neste computador com o backend local.'
        : 'O sistema será reiniciado e conectará ao servidor remoto informado.';

      const confirmacao = await dialog.showMessageBox({
        type: 'question',
        buttons: ['Depois', 'Reiniciar agora'],
        defaultId: 1,
        cancelId: 0,
        title: titulo,
        message: 'Reiniciar para aplicar o modo de rede?',
        detail: mensagem
      });

      if (confirmacao.response === 1) {
        app.relaunch();
        app.exit(0);
        return { sucesso: true, reiniciado: true };
      }
    }

    return { sucesso: true, reiniciado: false };
  } catch (error) {
    console.error('Erro ao salvar modo da estação:', error);
    return { sucesso: false, erro: error.message };
  }
});

function obterPortaServidor() {
  const porta = Number.parseInt(process.env.PORT, 10);
  return Number.isFinite(porta) && porta > 0 ? porta : 3001;
}

function checarPortaLivre(porta) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(porta);
  });
}

async function encontrarPortaDisponivel(portaInicial, tentativas = 20) {
  let portaAtual = portaInicial;
  for (let i = 0; i < tentativas; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const livre = await checarPortaLivre(portaAtual);
    if (livre) return portaAtual;
    portaAtual += 1;
  }
  throw new Error(`Nenhuma porta disponível encontrada a partir de ${portaInicial}.`);
}

function obterTimeoutLoadJanela(timeoutPadrao = 20000) {
  const viaEnv = Number.parseInt(process.env.CDS_LOAD_TIMEOUT_MS || '', 10);
  if (Number.isFinite(viaEnv) && viaEnv > 0) return viaEnv;
  return timeoutPadrao;
}

function anexarDiagnosticoWebRequest(window, urlAlvo) {
  try {
    const sess = window.webContents.session;
    if (!sess || !sess.webRequest) return () => {};
    const filtro = { urls: ['http://127.0.0.1:*/*', 'http://localhost:*/*'] };
    const onCompleted = (details) => {
      if (!details || details.fromCache) return;
      if (details.statusCode >= 400 || details.url === urlAlvo || /\.(js|css|png|woff2?)(\?|$)/i.test(details.url)) {
        registrarEtapaBoot('webRequest-completed', {
          url: details.url,
          statusCode: details.statusCode,
          method: details.method,
          type: details.resourceType
        });
      }
    };
    const onErrorOccurred = (details) => {
      registrarEtapaBoot('webRequest-error', {
        url: details && details.url ? details.url : null,
        error: details && details.error ? details.error : null,
        type: details && details.resourceType ? details.resourceType : null
      });
    };
    sess.webRequest.onCompleted(filtro, onCompleted);
    sess.webRequest.onErrorOccurred(filtro, onErrorOccurred);
    return () => {
      try {
        sess.webRequest.onCompleted(null);
        sess.webRequest.onErrorOccurred(null);
      } catch (_) { /* ignore */ }
    };
  } catch (error) {
    registrarEtapaBoot('webRequest-anexar-falhou', {
      erro: error && error.message ? error.message : String(error)
    });
    return () => {};
  }
}

function carregarJanelaComRobustez(window, url, timeout = obterTimeoutLoadJanela()) {
  return new Promise((resolve, reject) => {
    let finalizado = false;
    const navegacoes = [];
    let timer = null;
    const removerWebRequest = anexarDiagnosticoWebRequest(window, url);
    iniciarEtapaBoot('loadURL', { url, timeoutMs: timeout });

    function dispararTimeoutLoad(motivo) {
      const urlsNav = navegacoes.map((n) => n.url);
      const loopSuspeito = navegacoes.length >= 6
        && urlsNav.some((u) => /\/login/i.test(u))
        && urlsNav.some((u) => /\/(erp|pdv)/i.test(u));
      const erro = new Error(
        loopSuspeito
          ? `Loop de navegação detectado ao carregar ${url} (possível token inválido em storage preservado). Navegações=${navegacoes.length}`
          : `Timeout ao carregar ${url} (${motivo}; navegações=${navegacoes.length}; última=${urlsNav[urlsNav.length - 1] || null})`
      );
      erro.code = loopSuspeito ? 'CDS_NAV_REDIRECT_LOOP' : 'CDS_LOAD_TIMEOUT';
      erro.navegacoes = navegacoes.slice(-12);
      finalizarComErro(erro);
    }

    function reiniciarWatchdog(motivo) {
      if (finalizado) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => dispararTimeoutLoad(motivo), timeout);
    }

    // Watchdog inicial cobre TTFB; após did-navigate o prazo reinicia para medir
    // conclusão do documento/recursos — sem inflar o timeout nominal.
    reiniciarWatchdog('aguardando-did-navigate');

    function cleanup() {
      if (timer) clearTimeout(timer);
      try { removerWebRequest(); } catch (_) { /* ignore */ }
      window.webContents.off('did-finish-load', onFinish);
      window.webContents.off('did-fail-load', onFail);
      window.webContents.off('did-start-loading', onStartLoading);
      window.webContents.off('dom-ready', onDomReady);
      window.webContents.off('did-navigate', onNavigate);
      window.webContents.off('will-redirect', onWillRedirect);
    }

    function registrarNavegacao(tipo, alvo) {
      const item = {
        tipo,
        url: alvo || null,
        em: Date.now()
      };
      navegacoes.push(item);
      registrarEtapaBoot('nav-evento', item);
    }

    function finalizarComSucesso() {
      if (finalizado) return;
      finalizado = true;
      cleanup();
      const urlFinal = window.webContents.getURL() || url;
      concluirEtapaBoot('loadURL', { url: urlFinal, navegacoes: navegacoes.length });
      concluirEtapaBoot('did-finish-load', { url: urlFinal, navegacoes: navegacoes.length });
      talvezEncerrarSmokeComum({ ok: true, evento: 'did-finish-load', url: urlFinal });
      resolve();
    }

    function finalizarComErro(error) {
      if (finalizado) return;
      finalizado = true;
      cleanup();
      concluirEtapaBoot('loadURL', {
        erro: error,
        url,
        codigo: error && error.code ? error.code : null,
        navegacoes: (error && error.navegacoes) || navegacoes.slice(-12)
      });
      concluirEtapaBoot('did-fail-load', {
        erro: error,
        url,
        mensagem: error && error.message ? error.message : String(error),
        codigo: error && error.code ? error.code : null
      });
      talvezEncerrarSmokeComum({
        ok: false,
        evento: 'did-fail-load',
        url,
        codigo: error && error.code ? error.code : null,
        mensagem: error && error.message ? error.message : String(error)
      });
      reject(error);
    }

    function onStartLoading() {
      registrarNavegacao('did-start-loading', window.webContents.getURL() || url);
    }

    function onDomReady() {
      const urlAtual = window.webContents.getURL() || url;
      registrarNavegacao('dom-ready', urlAtual);
      window.webContents
        .executeJavaScript(
          `(() => {
            try {
              return {
                pathname: location.pathname,
                temToken: !!localStorage.getItem('token'),
                temUser: !!localStorage.getItem('user'),
                localStorageKeys: Object.keys(localStorage || {})
              };
            } catch (e) {
              return { erro: String(e && e.message ? e.message : e) };
            }
          })();`,
          true
        )
        .then((snap) => {
          registrarEtapaBoot('renderer-storage-snap', {
            url: urlAtual,
            temToken: !!(snap && snap.temToken),
            temUser: !!(snap && snap.temUser),
            localStorageKeys: snap && snap.localStorageKeys ? snap.localStorageKeys : [],
            pathname: snap && snap.pathname ? snap.pathname : null
          });
        })
        .catch((error) => {
          registrarEtapaBoot('renderer-storage-snap', {
            url: urlAtual,
            erro: error && error.message ? error.message : String(error)
          });
        });
    }

    function onNavigate(_event, navigatedUrl) {
      registrarNavegacao('did-navigate', navigatedUrl);
      reiniciarWatchdog('pos-did-navigate');
    }

    function onWillRedirect(_event, redirectUrl) {
      registrarNavegacao('will-redirect', redirectUrl);
    }

    function onFinish() {
      iniciarEtapaBoot('did-finish-load', { url: window.webContents.getURL() || url });
      finalizarComSucesso();
    }

    function onFail(event, errorCode, errorDescription, validatedURL, isMainFrame) {
      registrarNavegacao('did-fail-load', validatedURL || url);
      registrarEtapaBoot('chromium-did-fail-load', {
        errorCode,
        errorDescription,
        url: validatedURL || url,
        isMainFrame
      });
      if (!isMainFrame || errorCode === -3) return;
      iniciarEtapaBoot('did-fail-load', {
        errorCode,
        errorDescription,
        url: validatedURL || url,
        isMainFrame
      });
      const erro = new Error(`${errorDescription || 'Falha ao carregar página'} (${errorCode}) em ${validatedURL || url}`);
      erro.code = errorDescription || `ERR_${errorCode}`;
      erro.errorCode = errorCode;
      finalizarComErro(erro);
    }

    window.webContents.on('did-start-loading', onStartLoading);
    window.webContents.on('dom-ready', onDomReady);
    window.webContents.on('did-navigate', onNavigate);
    window.webContents.on('will-redirect', onWillRedirect);
    window.webContents.on('did-finish-load', onFinish);
    window.webContents.on('did-fail-load', onFail);
    window.loadURL(url).catch((error) => {
      const mensagem = String(error && error.message ? error.message : error);
      if (!mensagem.includes('ERR_ABORTED')) finalizarComErro(error);
    });
  });
}

function aguardarListening(server, timeout = 15000) {
  return new Promise((resolve, reject) => {
    if (!server) {
      reject(new Error('Servidor backend não foi inicializado.'));
      return;
    }
    if (server.listening) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Servidor não entrou em listening a tempo.'));
    }, timeout);

    function cleanup() {
      clearTimeout(timer);
      server.off('listening', onListening);
      server.off('error', onError);
    }

    function onListening() { cleanup(); resolve(); }
    function onError(error) { cleanup(); reject(error); }

    server.once('listening', onListening);
    server.once('error', onError);
  });
}

function carregarConfiguracaoServidor(modulo = 'erp') {
  if (process.argv.includes('--cds-forcar-local')) {
    console.log('Modo local forçado via argumento --cds-forcar-local');
    return { modo: 'local', ipServidor: '127.0.0.1', porta: obterPortaServidor() };
  }

  if (modulo === 'erp') {
    console.log('Módulo ERP: esta estação inicia sempre com servidor local integrado.');
    return { modo: 'local', ipServidor: '127.0.0.1', porta: obterPortaServidor() };
  }

  try {
    const configService = require('./backend/services/configuracaoService');
    configService.consumirFlagForcarModoLocal();
    configService.ensureConfigFile();
    const estacao = configService.getModoRedeEstacaoElectron();
    console.log('CONFIG ESTAÇÃO (PDV):', estacao);
    return estacao;
  } catch (err) {
    console.warn('Não foi possível ler config da estação, usando modo local.', err.message);
    return { modo: 'local', ipServidor: '127.0.0.1', porta: 3001 };
  }
}

async function aguardarLocalStateFirstInstall(userDataPath, tentativas = 40, intervaloMs = 100) {
  const localStatePath = path.join(userDataPath, 'Local State');
  for (let i = 0; i < tentativas; i += 1) {
    try {
      if (fs.existsSync(localStatePath) && fs.statSync(localStatePath).isFile()) {
        return localStatePath;
      }
    } catch (_) { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, intervaloMs));
  }
  const error = new Error('Local State do Electron não materializou após whenReady (FIRST_INSTALL).');
  error.code = 'TEF_CONTEXTO_LOCAL_STATE_AUSENTE';
  error.etapa = 'contexto-criptografico';
  throw error;
}

async function prepararChaveCriptograficaTef() {
  if (resultadoProvisionamentoChaveTef !== null) {
    return resultadoProvisionamentoChaveTef;
  }
  try {
    if (erroContextoPerfilTef) throw erroContextoPerfilTef;

    let permitirGeracaoChave = false;
    if (contextoPerfilTef && contextoPerfilTef.firstInstallPendente === true) {
      await aguardarLocalStateFirstInstall(contextoPerfilTef.userDataPath);
      contextoPerfilTef = finalizarContextoFirstInstall({
        app,
        modulo: MODULO_ELECTRON
      });
      permitirGeracaoChave = contextoPerfilTef.permitirGeracaoChave === true;
      console.info('[TEF] FIRST_INSTALL finalizado no userData definitivo:', {
        modulo: MODULO_ELECTRON,
        userDataPath: contextoPerfilTef.userDataPath,
        localStateSha256: contextoPerfilTef.localStateSha256,
        markerCriado: contextoPerfilTef.markerCriado === true
      });
    } else if (contextoPerfilTef && contextoPerfilTef.permitirGeracaoChave === true) {
      permitirGeracaoChave = true;
    } else if (contextoPerfilTef && contextoPerfilTef.modo === 'FIRST_INSTALL') {
      // Reabertura FIRST_INSTALL: permite bootstrap oficial da chave se estiver ausente.
      // provisionarChaveTef continua fail-closed se houver evidências TEF no banco.
      // Migração (MIGRATION) NÃO entra aqui — permanece sem geração automática.
      permitirGeracaoChave = true;
    }

    const resultado = await provisionarChaveTef({
      safeStorage,
      dbDir: process.env.DB_DIR,
      permitirGeracaoChave
    });
    console.info('[TEF] Chave TEF provisionada pelo armazenamento protegido:', {
      modulo: MODULO_ELECTRON,
      etapa: 'provisionamento-da-chave',
      origem: resultado.origem,
      modo: contextoPerfilTef && contextoPerfilTef.modo ? contextoPerfilTef.modo : null,
      permitirGeracaoChave
    });
    resultadoProvisionamentoChaveTef = true;
    return true;
  } catch (error) {
    delete process.env.TEF_ENCRYPTION_KEY;
    const codigo = error && error.code ? error.code : 'TEF_CHAVE_PROVISIONAMENTO_FALHOU';
    const etapa = error && error.etapa ? error.etapa : 'provisionamento-da-chave';
    const mensagem = error && error.message
      ? error.message
      : 'O armazenamento seguro da chave TEF está indisponível.';
    const firstInstall = contextoPerfilTef
      && (contextoPerfilTef.modo === 'FIRST_INSTALL'
        || contextoPerfilTef.firstInstallPendente === true);

    // Instalação nova: ERP pode abrir sem TEF se a chave/contexto ainda não puder
    // ser concluído com segurança. Migração/contexto corrompido permanece fail-closed.
    // Sem showErrorBox aqui: evita alarme falso ao cliente a cada abertura; TEF fica off.
    if (firstInstall
        && (codigo === 'TEF_CONTEXTO_LOCAL_STATE_AUSENTE'
          || codigo === 'TEF_CHAVE_ARMAZENAMENTO_INDISPONIVEL'
          || codigo === 'TEF_CHAVE_AUSENTE_SEM_FALLBACK'
          || codigo === 'TEF_CHAVE_DESCRIPTOGRAFIA_FALHOU'
          || codigo === 'TEF_CHAVE_VERIFICACAO_FALHOU'
          || codigo === 'TEF_CHAVE_INVALIDA'
          || codigo === 'TEF_CHAVE_PROVISIONAMENTO_FALHOU')) {
      console.error('[TEF] FIRST_INSTALL: TEF indisponível; ERP segue sem chave TEF:', {
        modulo: MODULO_ELECTRON,
        etapa,
        codigo,
        mensagem,
        causaNativa: error.cause ? {
          nome: error.cause.name || null,
          codigo: error.cause.code || null
        } : null
      });
      resultadoProvisionamentoChaveTef = 'tef-indisponivel-first-install';
      return resultadoProvisionamentoChaveTef;
    }

    console.error('[TEF] Startup bloqueado por falha criptográfica:', {
      modulo: MODULO_ELECTRON,
      etapa,
      codigo,
      causaNativa: error.cause ? {
        nome: error.cause.name || null,
        codigo: error.cause.code || null
      } : null
    });
    dialog.showErrorBox('TEF indisponível', `${mensagem}\n\nEtapa: ${etapa}\nCódigo: ${codigo}`);
    resultadoProvisionamentoChaveTef = false;
    return false;
  }
}

async function exigirChaveCriptograficaTef() {
  const resultado = await prepararChaveCriptograficaTef();
  if (resultado === true || resultado === 'tef-indisponivel-first-install') return;
  const error = new Error('O backend não será iniciado sem a chave criptográfica TEF validada.');
  error.code = 'TEF_STARTUP_BLOQUEADO';
  error.etapa = 'provisionamento-da-chave';
  throw error;
}

function agendarInitClientErpOficialSeAutorizado() {
  // SPRINT-51.61 — INIT_CLIENT único no processo ERP (env gated; sem cobrança).
  if (String(process.env.CDS_TEF_ERP_INIT_CLIENT_ONCE || '').trim() !== '1') return;
  if (String(process.env.CDS_APP_MODULO || '').toLowerCase() !== 'erp') return;
  setImmediate(() => {
    try {
      const initOnce = require('./docs/homologacao/tef/SPRINT-51.61/tef-51-61-erp-init-once');
      Promise.resolve()
        .then(() => initOnce.executar())
        .then((r) => {
          console.log('[SPRINT-51.61]', JSON.stringify({
            classificacao: r?.classificacao,
            ok: r?.ok,
            erpPid: process.pid,
            hostPid: r?.nativeHost?.pid || null,
            hostSessionId: r?.nativeHost?.hostSessionId || null
          }));
        })
        .catch((error) => {
          console.error('[SPRINT-51.61] INIT ERP falhou', error && error.message ? error.message : error);
        });
    } catch (error) {
      console.error('[SPRINT-51.61] não foi possível carregar init-once', error && error.message ? error.message : error);
    }
  });
}

function iniciarBackendLocal(tituloJanela) {
  aplicarRecuperacaoModoLocal();
  const portaPreferida = obterPortaServidor();
  return encontrarPortaDisponivel(portaPreferida)
    .then(async (portaLivre) => {
      process.env.PORT = String(portaLivre);
      iniciarEtapaBoot('backend-iniciar', { porta: portaLivre, origem: 'local-emergencia' });
      await exigirChaveCriptograficaTef();
      const server = require('./backend/server');
      concluirEtapaBoot('backend-iniciar', { porta: portaLivre, origem: 'local-emergencia' });
      iniciarEtapaBoot('backend-listening', { porta: portaLivre, origem: 'local-emergencia' });
      await aguardarListening(server);
      return server;
    })
    .then((server) => {
      const address = server.address();
      const portaReal = address && typeof address === 'object' ? address.port : obterPortaServidor();
      concluirEtapaBoot('backend-listening', { porta: portaReal, origem: 'local-emergencia' });
      const janela = createWindow(portaReal, tituloJanela);
      agendarInitClientErpOficialSeAutorizado();
      return janela;
    });
}

function imprimirHtmlEmJanelaOculta(html, deviceName, callback) {
  const printWindow = new BrowserWindow({
    width: 380,
    height: 900,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  const printOptions = {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' }
  };
  if (deviceName) printOptions.deviceName = deviceName;

  printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(enriquecerHtmlImpressaoTermica(String(html || '')))}`);
  printWindow.webContents.once('did-finish-load', async () => {
    await printWindow.webContents.executeJavaScript('new Promise(r => setTimeout(r, 600));');
    printWindow.webContents.print(printOptions, () => {
      if (!printWindow.isDestroyed()) printWindow.destroy();
      if (typeof callback === 'function') callback();
    });
  });
}

function registrarHandlersIpc() {
  registrarIpcAbrirModulo(ipcMain);
  registrarIpcForcarReflow(ipcMain);
  registrarIpcAbrirComprovante(ipcMain);
  registrarIpcImprimirRelatorioHtml(ipcMain);

  ipcMain.removeHandler('imprimir-danfe-silencioso');
  ipcMain.handle('imprimir-danfe-silencioso', async (event, html, deviceName) => {
    const printWindow = new BrowserWindow({
      width: 380,
      height: 720,
      show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true }
    });
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(enriquecerHtmlImpressaoTermica(html))}`);
    const device = nomeImpressoraTermicaValido(deviceName);
    if (!device) {
      if (!printWindow.isDestroyed()) printWindow.close();
      return { sucesso: false, motivo: 'sem-impressora-termica' };
    }
    const printOptions = {
      silent: true,
      printBackground: true,
      deviceName: device,
      margins: { marginType: 'none' }
    };
    return new Promise((resolve, reject) => {
      printWindow.webContents.print(printOptions, (success, errorType) => {
        if (!printWindow.isDestroyed()) printWindow.close();
        if (success) resolve({ sucesso: true });
        else reject(new Error(`Falha na impressão: ${errorType}`));
      });
    });
  });

  ipcMain.removeHandler('selecionar-pasta-backup');
  ipcMain.handle('selecionar-pasta-backup', async (event) => {
    const { selecionarPastaBackup: abrirSeletorPasta } = require('./backend/services/electronDialogoService');
    const resultado = abrirSeletorPasta(event);
    return resultado || { sucesso: false, cancelado: true };
  });
}

function injetarHostnameEstacao(webContents) {
  if (!webContents || webContents.isDestroyed()) return;
  const hostname = os.hostname();
  const script = `(function(){try{var h=${JSON.stringify(hostname)};sessionStorage.setItem('cds_estacao_hostname',h);window.__CDS_ESTACAO_HOSTNAME__=h;}catch(e){}})();`;
  webContents.executeJavaScript(script, true).catch(() => {});
}

function criarMainWindow(tituloJanela, opcoes = {}) {
  const argumentosExtras = [];
  if (opcoes.modoClienteRemoto) {
    const { ipServidor, porta } = opcoes.modoClienteRemoto;
    argumentosExtras.push(`--cds-modo-cliente=${ipServidor}:${porta}`);
  }

  iniciarEtapaBoot('BrowserWindow');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: tituloJanela || 'CDS Sistemas',
    show: false,
    autoHideMenuBar: true,
    focusable: true,
    skipTaskbar: false,
    icon: resolverIconeJanela(),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: argumentosExtras
    }
  });
  concluirEtapaBoot('BrowserWindow', { id: mainWindow.id });

  global.mainWindow = mainWindow;
  registrarJanelaPrincipalComoModulo(appModuloAtual === 'pdv' ? 'pdv' : 'erp', mainWindow);
  registrarHandlersIpc();
  registrarHandlersDiagnostico();

  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('[ELECTRON] Erro no preload:', preloadPath, error?.message || error);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    injetarHostnameEstacao(mainWindow.webContents);
  });

  configurarAberturaJanelas(mainWindow);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });

  return mainWindow;
}

function montarUrlLogin(baseUrl) {
  const modulo = appModuloAtual === 'pdv' ? 'pdv' : 'erp';
  const hostname = encodeURIComponent(os.hostname());
  return `${baseUrl}/login?modulo=${modulo}&estacao_hostname=${hostname}`;
}

function abrirJanelaApp(url, tituloErro, mensagemErro, tituloJanela, opcoes = {}) {
  criarMainWindow(tituloJanela, opcoes);

  // RC3.16.4 — evidência de loadURL + snapshot de origin/CONFIG no renderer
  console.log('[RC3.16.4] loadURL (não loadFile):', url);
  anexarAuditoriaNaJanela(mainWindow, url, metadadosPacote());

  return carregarJanelaComRobustez(mainWindow, url)
    .then(() => {
      mainWindow.maximize();
      mainWindow.show();
    })
    .catch(async (error) => {
      if (opcoes.modoClienteRemoto) {
        const acao = await tratarFalhaConexaoRemota({
          error,
          configServidor: opcoes.modoClienteRemoto,
          remoteUrl: url,
          modulo: appModuloAtual
        });

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.destroy();
          mainWindow = null;
        }

        if (acao === 'retry') {
          return abrirJanelaApp(url, tituloErro, mensagemErro, tituloJanela, opcoes);
        }

        if (acao === 'local') {
          const confirmado = await confirmarModoLocalEmergencia(appModuloAtual);
          if (!confirmado) {
            return abrirJanelaApp(url, tituloErro, mensagemErro, tituloJanela, opcoes);
          }
          try {
            await iniciarBackendLocal(tituloJanela);
            return;
          } catch (localErr) {
            dialog.showErrorBox(
              'Erro ao iniciar servidor local',
              `${localErr.message}\n\nDB_DIR: ${process.env.DB_DIR}`
            );
          }
        }

        app.quit();
        return;
      }

      if (String(process.env.CDS_ELECTRON_SMOKE_AUTOQUIT || '').trim() === '1') {
        registrarEtapaBoot('smoke-load-falhou', {
          tituloErro,
          mensagem: error && error.message ? error.message : String(error)
        });
        return;
      }
      dialog.showErrorBox(tituloErro, mensagemErro(error));
      app.quit();
    });
}

async function createWindow(serverPort, tituloJanela) {
  definirSessaoClienteRemoto(null);
  const urlLogin = montarUrlLogin(`http://127.0.0.1:${serverPort}`);

  iniciarEtapaBoot('probe-http-login', { porta: serverPort, url: urlLogin });
  const [probePing, probeLogin] = await Promise.all([
    probeHttpLocal('/ping', serverPort),
    probeHttpLocal('/login', serverPort)
  ]);
  concluirEtapaBoot('probe-http-login', {
    porta: serverPort,
    url: urlLogin,
    ping: probePing,
    login: probeLogin,
    backendRespondeAntesDoLoadURL: !!(probePing.ok && probeLogin.ok),
    erro: (probePing.ok && probeLogin.ok)
      ? null
      : new Error(`HTTP indisponível antes do loadURL (ping=${probePing.ok}, login=${probeLogin.ok})`)
  });

  if (!probePing.ok || !probeLogin.ok) {
    const detalhe = [
      `Porta efetiva: ${serverPort}`,
      `URL alvo: ${urlLogin}`,
      `GET /ping: ${probePing.ok ? probePing.statusCode : probePing.erro}`,
      `GET /login: ${probeLogin.ok ? probeLogin.statusCode : probeLogin.erro}`
    ].join('\n');
    registrarEtapaBoot('err-failed-diagnostico', {
      classificacao: 'backend-http-indisponivel-antes-loadURL',
      porta: serverPort,
      url: urlLogin,
      ping: probePing,
      login: probeLogin
    });
    talvezEncerrarSmokeComum({
      ok: false,
      evento: 'probe-http-login',
      classificacao: 'backend-http-indisponivel-antes-loadURL',
      url: urlLogin
    });
    if (String(process.env.CDS_ELECTRON_SMOKE_AUTOQUIT || '').trim() !== '1') {
      dialog.showErrorBox(
        'Erro ao iniciar servidor',
        `O backend não respondeu em HTTP antes do loadURL.\n\n${detalhe}\n\nDB_DIR: ${process.env.DB_DIR}`
      );
      app.quit();
    }
    return null;
  }

  return abrirJanelaApp(
    urlLogin,
    'Erro ao iniciar servidor',
    (error) => [
      'Falha ao carregar a UI no renderer após o backend responder em HTTP.',
      '',
      `URL: ${urlLogin}`,
      `Porta: ${serverPort}`,
      `GET /ping: ${probePing.statusCode}`,
      `GET /login: ${probeLogin.statusCode}`,
      '',
      error.message,
      '',
      `DB_DIR: ${process.env.DB_DIR}`
    ].join('\n'),
    tituloJanela
  );
}

function createWindowRemote(remoteUrl, tituloJanela, configServidor = {}) {
  definirSessaoClienteRemoto({
    ipServidor: configServidor.ipServidor,
    porta: configServidor.porta
  });

  return abrirJanelaApp(
    montarUrlLogin(remoteUrl),
    'Erro ao carregar servidor remoto',
    (error) => `Não foi possível conectar ao servidor remoto.\n\n${error.message}`,
    tituloJanela,
    {
      modoClienteRemoto: {
        ipServidor: configServidor.ipServidor,
        porta: configServidor.porta
      }
    }
  );
}

function iniciarAplicacaoElectron(options = {}) {
  const { modulo, tituloJanela = 'CDS Sistemas' } = options;
  if (modulo !== MODULO_ELECTRON) {
    const error = new Error('O módulo solicitado diverge da identidade definida pelo entrypoint Electron.');
    error.code = 'TEF_MODULO_DIVERGENTE';
    throw error;
  }
  appModuloAtual = modulo;

  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-software-rasterizer');
  app.commandLine.appendSwitch('disable-features', 'UseSkiaRenderer');
  // RC3.16.4 — evita Chromium reutilizar JS/CSS antigos de http://127.0.0.1 após rebuilds
  app.commandLine.appendSwitch('disable-http-cache');

  app.whenReady().then(async () => {
    try {
      iniciarEtapaBoot('preparar-chave-tef');
      const chaveTefOk = await prepararChaveCriptograficaTef();
      concluirEtapaBoot('preparar-chave-tef', {
        resultado: chaveTefOk === true
          ? 'ok'
          : (chaveTefOk === 'tef-indisponivel-first-install' ? 'tef-indisponivel-first-install' : 'bloqueado')
      });
      if (!chaveTefOk) {
        app.quit();
        return;
      }

      iniciarEtapaBoot('preparar-diretorios');
      if (!fs.existsSync(process.env.DB_DIR)) {
        fs.mkdirSync(process.env.DB_DIR, { recursive: true });
      }

      const fiscalDir = path.join(process.env.DB_DIR, 'fiscal');
      if (!fs.existsSync(fiscalDir)) fs.mkdirSync(fiscalDir, { recursive: true });
      ['xml', 'danfe', 'debug', 'certificados'].forEach(sub => {
        const dir = path.join(fiscalDir, sub);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      });

      process.env.FISCAL_DIR = fiscalDir;
      concluirEtapaBoot('preparar-diretorios', {
        dbDir: process.env.DB_DIR,
        fiscalDir
      });

      iniciarEtapaBoot('auditoria-pacote');
      const auditoria = registrarAuditoriaStartup({ modulo: appModuloAtual });
      concluirEtapaBoot('auditoria-pacote', {
        ausentes: auditoria.ausentes.length,
        rodandoDeAsar: !!(auditoria.meta && auditoria.meta.rodandoDeAsar)
      });

      iniciarEtapaBoot('limpeza-cache-http');
      iniciarEtapaBoot('limpeza-cache-codigo');
      const caches = await invalidarCachesSessao();
      concluirEtapaBoot('limpeza-cache-http', {
        status: caches.operacoes.cacheHttp.status,
        erro: caches.operacoes.cacheHttp.status === 'falhou'
          ? new Error(caches.operacoes.cacheHttp.erro || 'clearCache falhou')
          : null
      });
      concluirEtapaBoot('limpeza-cache-codigo', {
        status: caches.operacoes.cacheCodigo.status,
        urls: caches.operacoes.cacheCodigo.urls,
        erro: caches.operacoes.cacheCodigo.status === 'falhou'
          ? new Error(caches.operacoes.cacheCodigo.erro || 'clearCodeCaches falhou')
          : null
      });

      // Chamador examina sucesso: falha => modo degradado explícito (não bloqueia boot).
      if (!caches.sucesso || caches.modo !== 'ok') {
        registrarEtapaBoot('cache-modo-degradado', {
          sucesso: false,
          modo: caches.modo || 'degradado',
          clearCache: caches.clearCache === true,
          clearCodeCaches: caches.clearCodeCaches === true,
          clearStorageData: caches.clearStorageData === true,
          politicaFalha: caches.politicaFalha || 'degradado',
          mensagem: 'Limpeza de cache incompleta; storage preservado; boot continua em modo degradado.'
        });
      } else {
        registrarEtapaBoot('cache-ok', {
          sucesso: true,
          modo: 'ok',
          clearCache: true,
          clearCodeCaches: true,
          clearStorageData: false
        });
      }

      // RC3.16.5 — manifesto/hashes: pacote inconsistente não inicia o ERP (asar)
      const integridade = garantirIntegridadeOuAbortar({ modulo: appModuloAtual });
      if (!integridade.ok) {
        app.quit();
        return;
      }

      const avisoPacote = mensagemPacoteDesatualizado(auditoria.ausentes);
      if (avisoPacote && auditoria.meta.rodandoDeAsar) {
        dialog.showErrorBox('Pacote Electron desatualizado (RC3.16.4)', avisoPacote);
        app.quit();
        return;
      } else if (avisoPacote) {
        console.error(avisoPacote);
      }

      console.log('[RC3.16.5] diagnostico-resumo', coletarDiagnostico());

      const configServidor = carregarConfiguracaoServidor(appModuloAtual);

      if (configServidor.modo === 'cliente') {
        console.log(`Modo CLIENTE ativado. Servidor: http://${configServidor.ipServidor}:${configServidor.porta}`);
        iniciarConexaoClienteRemoto({
          configServidor,
          modulo: appModuloAtual,
          abrirJanelaRemota: (urlBase) => createWindowRemote(urlBase, tituloJanela, configServidor),
          iniciarServidorLocal: () => iniciarBackendLocal(tituloJanela),
          encerrarApp: () => app.quit()
        }).catch((error) => {
          dialog.showErrorBox('Erro ao conectar no servidor', error.message || String(error));
          app.quit();
        });
        return;
      }

      if (modulo === 'pdv') {
        console.log('PDV local: iniciando backend compartilhado...');
      }

      const portaPreferida = obterPortaServidor();
      encontrarPortaDisponivel(portaPreferida)
        .then(async (portaLivre) => {
          process.env.PORT = String(portaLivre);
          iniciarEtapaBoot('backend-iniciar', { porta: portaLivre });
          await exigirChaveCriptograficaTef();
          const server = require('./backend/server');
          concluirEtapaBoot('backend-iniciar', { porta: portaLivre });
          iniciarEtapaBoot('backend-listening', { porta: portaLivre });
          await aguardarListening(server);
          const address = server.address();
          const portaReal = address && typeof address === 'object' ? address.port : portaLivre;
          concluirEtapaBoot('backend-listening', { porta: portaReal });
          return { server, portaReal };
        })
        .then(({ portaReal }) => {
          createWindow(portaReal, tituloJanela);
          agendarInitClientErpOficialSeAutorizado();
        })
        .catch((error) => {
          concluirEtapaBoot('backend-iniciar', { erro: error });
          concluirEtapaBoot('backend-listening', { erro: error });
          talvezEncerrarSmokeComum({
            ok: false,
            evento: 'backend-falhou',
            mensagem: error && error.message ? error.message : String(error)
          });
          if (String(process.env.CDS_ELECTRON_SMOKE_AUTOQUIT || '').trim() !== '1') {
            dialog.showErrorBox('Erro ao iniciar servidor', `${error.message}\n\nDB_DIR: ${process.env.DB_DIR}`);
            app.quit();
          }
        });
    } catch (error) {
      registrarEtapaBoot('boot-fatal', { erro: descreverErroBoot(error) });
      talvezEncerrarSmokeComum({
        ok: false,
        evento: 'boot-fatal',
        mensagem: error && error.message ? error.message : String(error)
      });
      if (String(process.env.CDS_ELECTRON_SMOKE_AUTOQUIT || '').trim() !== '1') {
        dialog.showErrorBox('Erro ao iniciar o sistema', error.stack || String(error));
        app.quit();
      }
    }
  });

  app.on('window-all-closed', () => {
    try {
      const cm = require('./backend/motores/equipamentos/connection/ConnectionManager');
      if (cm && typeof cm.closeAll === 'function') {
        cm.closeAll().catch(() => {});
      }
    } catch (_) { /* ignore */ }
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    try {
      const cm = require('./backend/motores/equipamentos/connection/ConnectionManager');
      if (cm && typeof cm.closeAll === 'function') {
        cm.closeAll().catch(() => {});
      }
    } catch (_) { /* ignore */ }
  });
}

module.exports = { iniciarAplicacaoElectron };
