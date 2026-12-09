# ELECTRON-ERP-RUNTIME-02 — Relatório de fechamento do runtime ERP

**Data:** 2026-12-08 (execução local)  
**Electron:** 22.3.27  
**Ambiente:** `E:\PROJETOS CDS\CDS-AGRO`  
**Status final:** **APROVADO** (com artefato de distribuição **NÃO VALIDADO**)

---

## 1. Causa raiz do ERR_FAILED / falha de load

### Evidência runtime

1. **Backend HTTP disponível antes do `loadURL`**
   - Porta efetiva: `3001`
   - URL: `http://127.0.0.1:3001/login?modulo=erp&estacao_hostname=...`
   - Probe: `GET /ping` → 200 e `GET /login` → 200 (`backendRespondeAntesDoLoadURL: true`)

2. **Não era indisponibilidade de porta/rota/processo**
   - `backend-listening` concluiu com sucesso na mesma porta usada pelo renderer.

3. **Chromium iniciava a navegação**
   - Eventos observados: `did-start-loading` → `did-navigate` no `/login`.
   - Em boot frio, o TTFB até `did-navigate` consumia grande parte do watchdog fixo de 20s iniciado no `loadURL`.
   - O watchdog abortava com timeout **antes** de `dom-ready`/`did-finish-load`, sem `did-fail-load` de main frame do Chromium.

4. **Erro de rede observado no subrecurso (não main frame)**
   - `net::ERR_CACHE_MISS` em ` /vendor/fontawesome/webfonts/fa-solid-900.woff2`
   - Ocorreu após `clearCache()` + `disable-http-cache` (comportamento esperado de miss).
   - O mesmo font recompletava em seguida com HTTP 200.
   - **Não** bloqueou o main frame quando o watchdog media a fase correta.

### Classificação

| Hipótese | Resultado |
|---|---|
| Backend não escuta / porta errada | **Refutada** |
| Rota `/login` indisponível | **Refutada** |
| Cache HTTP como causa do boot | **Refutada** (ambas operações OK; storage preservado) |
| Falha de renderer/GPU permanente | **Refutada** (3 boots ERP + 1 PDV com `did-finish-load`) |
| Watchdog de load contando TTFB a frio | **Confirmada** |
| `ERR_CACHE_MISS` em font após limpeza | **Observada** (transitória, subrecurso) |

**Causa raiz:** falsa falha de carregamento causada pelo watchdog de 20s contar o TTFB do boot frio a partir do `loadURL`, abortando a navegação já comprometida (`did-navigate`) antes do `did-finish-load`. O sintoma histórico “ERR_FAILED” no runtime local não se reproduziu como `errorCode=-2` de main frame; o abort operacional era `CDS_LOAD_TIMEOUT`, com `ERR_CACHE_MISS` apenas em font após invalidação de cache.

**Correção aplicada:** reinício do watchdog em `did-navigate` (prazo nominal permanece 20s; não houve aumento do timeout como “fix”). Timeout diagnóstico opcional via `CDS_LOAD_TIMEOUT_MS` apenas para medição.

---

## 2. Arquivos alterados (escopo)

| Arquivo | Alteração |
|---|---|
| `electron-erp.js` | Instrumentação de entry/`whenReady`; `uncaughtException`/`unhandledRejection` passam a encerrar o processo após log (não absorvem falha fatal) |
| `electron-common.js` | Timeline das 12 etapas; probe HTTP pré-`loadURL`; exame de `caches.sucesso` com modo degradado; webRequest diag; watchdog pós-`did-navigate`; smoke autoquit |
| `electron-auditoria-rc3164.js` | Política explícita `modo=ok\|degradado`; `sucesso` só se ambas limpezas OK; sem `clearStorageData` |
| `tests/faturamento/electron-audit-cache-01.test.js` | Cobertura de modo degradado / storage |
| `tests/electron/erp-runtime-02-estrutural.test.js` | Regressão estrutural das etapas e cache |
| `tests/electron/erp-runtime-02-smoke.js` | Smoke real ERP/PDV |
| `docs/auditorias/ELECTRON-ERP-RUNTIME-02-*` | Logs/JSON de evidência + este relatório |

**Não alterados (restrição):** versão do Electron, bancos, regras fiscais/financeiras, PDV funcional (só compartilhou runtime comum), `npm audit fix`.  
**Preexistentes preservados:** `package.json`, `package-lock.json`, `backend/databaseProviders/`.

---

## 3. Cache e storage

- `clearCache()`: **validado** (`status: concluido`, `cache-ok`)
- `clearCodeCaches({ urls: [] })`: **validado**
- Falhas independentes; `sucesso` geral só com as duas OK
- Chamador examina `caches.sucesso` / `caches.modo`
- Falha ⇒ **modo degradado** (boot continua; não declara limpeza OK)
- `clearStorageData` **não** chamado; cookies/localStorage/sessionStorage preservados

---

## 4. Exceções

- `uncaughtException` / `unhandledRejection` logam diagnóstico e chamam `app.exit(1)` / `process.exit(1)`
- Não há absorção silenciosa de falha fatal

---

## 5. Testes

| Teste | Resultado |
|---|---|
| ERP smoke ×3 (Electron 22.3.27) | **APROVADO** — `docs/auditorias/ELECTRON-ERP-RUNTIME-02-smoke-erp.json` |
| PDV smoke ×1 | **APROVADO** — `...-smoke-pdv.json` |
| Cache unitário | **APROVADO** |
| RC3.16.4 estrutural | **APROVADO** (asar SKIP) |
| Estrutural runtime-02 | **APROVADO** |
| `node --check` (arquivos do escopo) | **APROVADO** |
| `git diff --check` | **APROVADO** |
| Alterações fora do escopo | **Nenhuma introduzida** nesta sprint (`package.json`/`databaseProviders` só preexistentes) |

---

## 6. Artefato de distribuição

- `dist20-07/erp/win-unpacked/resources/app.asar`: **ausente**
- Comparação asar × fonte: **NÃO VALIDADO**
- Nenhum build/instalador de produção foi gerado

---

## 7. Critérios de aprovação

| # | Critério | Status |
|---|---|---|
| 1 | Causa do ERR_FAILED/falha de load identificada | **OK** |
| 2 | ERP 3 inicializações consecutivas | **OK** |
| 3 | PDV continua aprovado | **OK** |
| 4 | Duas operações de cache validadas no runtime | **OK** |
| 5 | Storage persistente preservado | **OK** |
| 6 | Regressão RC3.16.4 | **OK** |
| 7 | Sem alterações indevidas fora do escopo | **OK** |
| — | Artefato asar | **NÃO VALIDADO** |

---

## 8. Encerramento

Sprint **ELECTRON-ERP-RUNTIME-02** pronta para auditoria do Tech Lead.  
**Não iniciar outra sprint** antes dessa auditoria.
