'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3').verbose();
const test = require('node:test');

const {
  createDatabaseProviders,
  resolveDatabaseConfig,
  CATALOG_PROJECTION_CONTRACT,
  assertProjectionFreshness
} = require('../../backend/databaseProviders');

function isolatedConfig(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-'));
  return {
    root,
    config: resolveDatabaseConfig({
      env: {
        DB_DIR: path.join(root, 'legacy-data'),
        CDS_DB_FISCAL_PATH: path.join(root, 'fiscal', 'fiscal-test.db'),
        CDS_DB_GERENCIAL_PATH: path.join(root, 'gerencial', 'gerencial-test.db'),
        ...overrides
      }
    })
  };
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, (error) => error ? reject(error) : resolve()));
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (error, row) => error ? reject(error) : resolve(row)));
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
}

function openRaw(filePath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath, (error) => error ? reject(error) : resolve(db));
  });
}

function closeRaw(db) {
  return new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
}

async function createProbeTable(filePath) {
  const db = await openRaw(filePath);
  try {
    await run(db, 'CREATE TABLE isolated_probe (value TEXT NOT NULL)');
  } finally {
    await closeRaw(db);
  }
}

test('abre dois arquivos independentes e isola gravações em ambos os sentidos', async (t) => {
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-f-')), 'f.db'),
    CDS_DB_GERENCIAL_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-g-')), 'g.db')
  } });
  const fiscalDir = path.dirname(providers.config.fiscalPath);
  const gerencialDir = path.dirname(providers.config.gerencialPath);
  t.after(async () => {
    await providers.close();
    fs.rmSync(fiscalDir, { recursive: true, force: true });
    fs.rmSync(gerencialDir, { recursive: true, force: true });
  });

  await Promise.all([providers.fiscal.open(), providers.gerencial.open()]);
  assert.notEqual(providers.config.fiscalPath, providers.config.gerencialPath);
  assert.equal(providers.getReadiness().state, 'READY');
  assert.notEqual(providers.fiscal.databaseId, providers.gerencial.databaseId);

  await createProbeTable(providers.config.fiscalPath);
  await createProbeTable(providers.config.gerencialPath);
  await providers.fiscal.execute({ type: 'insert', table: 'isolated_probe', values: { value: 'only-fiscal' } });
  const fiscalRows = await providers.fiscal.execute({ type: 'select', table: 'isolated_probe', columns: ['value'] });
  assert.equal(fiscalRows[0].value, 'only-fiscal');

  await providers.gerencial.execute({ type: 'insert', table: 'isolated_probe', values: { value: 'only-gerencial' } });
  const gerencialRows = await providers.gerencial.execute({ type: 'select', table: 'isolated_probe', columns: ['value'] });
  assert.equal(gerencialRows[0].value, 'only-gerencial');
  assert.equal((await providers.fiscal.execute({ type: 'select', table: 'isolated_probe', columns: ['value'] }))[0].value, 'only-fiscal');
});

test('rejeita caminhos iguais e caminho Gerencial dentro dos documentos fiscais', () => {
  const samePath = path.join(os.tmpdir(), 'cds-db01-same.db');
  assert.throws(() => resolveDatabaseConfig({ env: {
    CDS_DB_FISCAL_PATH: samePath,
    CDS_DB_GERENCIAL_PATH: samePath
  } }), { code: 'DATABASE_PATHS_MUST_BE_DISTINCT' });

  const root = path.join(os.tmpdir(), 'cds-db01-docs-check');
  assert.throws(() => resolveDatabaseConfig({ env: {
    DB_DIR: root,
    CDS_DB_FISCAL_PATH: path.join(root, 'mercadao.db'),
    CDS_DB_GERENCIAL_PATH: path.join(root, 'fiscal', 'gerencial.db')
  } }), { code: 'GERENCIAL_DATABASE_IN_FISCAL_DOCUMENTS_DIR' });
});

test('resolve caminhos relativos e rejeita symlink com descendente ainda inexistente antes de criar arquivos', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-alias-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'physical');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');

  const fiscal = path.join(alias, 'missing-child', 'same.db');
  const gerencial = path.join(target, 'missing-child', 'same.db');
  const relativeConfig = resolveDatabaseConfig({ env: {
    CDS_DB_FISCAL_PATH: path.relative(process.cwd(), fiscal),
    CDS_DB_GERENCIAL_PATH: path.join(root, 'separate.db')
  } });
  assert.equal(relativeConfig.fiscalPath, path.join(target, 'missing-child', 'same.db'));

  assert.throws(() => resolveDatabaseConfig({ env: {
    CDS_DB_FISCAL_PATH: fiscal,
    CDS_DB_GERENCIAL_PATH: gerencial
  } }), { code: 'DATABASE_PATHS_MUST_BE_DISTINCT' });
  assert.equal(fs.existsSync(fiscal), false);
  assert.equal(fs.existsSync(gerencial), false);
});

test('rejeita aliases por hard link sem abrir ou criar outra base', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-hardlink-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fiscal = path.join(root, 'fiscal.db');
  const gerencial = path.join(root, 'gerencial.db');
  fs.writeFileSync(fiscal, 'isolated test fixture');
  fs.linkSync(fiscal, gerencial);
  assert.throws(() => resolveDatabaseConfig({ env: {
    CDS_DB_FISCAL_PATH: fiscal,
    CDS_DB_GERENCIAL_PATH: gerencial
  } }), { code: 'DATABASE_PATHS_MUST_BE_DISTINCT' });
});

test('abertura usa o destino físico validado se um junction mudar após a resolução', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-junction-race-'));
  const physicalFiscal = path.join(root, 'physical-fiscal');
  const physicalGerencial = path.join(root, 'physical-gerencial');
  const linkFiscal = path.join(root, 'link-fiscal');
  const linkGerencial = path.join(root, 'link-gerencial');
  fs.mkdirSync(physicalFiscal);
  fs.mkdirSync(physicalGerencial);
  fs.symlinkSync(physicalFiscal, linkFiscal, process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(physicalGerencial, linkGerencial, process.platform === 'win32' ? 'junction' : 'dir');

  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: path.join(linkFiscal, 'fiscal.db'),
    CDS_DB_GERENCIAL_PATH: path.join(linkGerencial, 'gerencial.db')
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const replaceJunction = (alias, target) => {
    fs.rmSync(alias, { recursive: true, force: true });
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  };
  const originalDatabase = sqlite3.Database;
  let swappedFiscal = false;
  let swappedGerencial = false;
  sqlite3.Database = function DatabaseAfterJunctionSwap(filePath, ...args) {
    const resolved = path.resolve(filePath);
    if (!swappedFiscal && resolved === providers.config.fiscalPath) {
      swappedFiscal = true;
      replaceJunction(linkFiscal, physicalGerencial);
    } else if (!swappedGerencial && resolved === providers.config.gerencialPath) {
      swappedGerencial = true;
      replaceJunction(linkGerencial, physicalFiscal);
    }
    return new originalDatabase(filePath, ...args);
  };
  try {
    await providers.fiscal.open();
    await providers.gerencial.open();
  } finally {
    sqlite3.Database = originalDatabase;
  }

  assert.equal(swappedFiscal, true);
  assert.equal(swappedGerencial, true);
  assert.equal(providers.fiscal.getStatus().state, 'READY');
  assert.equal(providers.gerencial.getStatus().state, 'READY');
  assert.equal(fs.existsSync(path.join(physicalGerencial, 'fiscal.db')), false);
  assert.equal(fs.existsSync(path.join(physicalFiscal, 'gerencial.db')), false);
  assert.equal(fs.existsSync(path.join(physicalFiscal, 'fiscal.db')), true);
  assert.equal(fs.existsSync(path.join(physicalGerencial, 'gerencial.db')), true);
});

test('recusa troca do diretório pai antes de inicializar a identidade da base', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-parent-race-'));
  const fiscalDir = path.join(root, 'fiscal');
  const originalFiscalDir = path.join(root, 'fiscal-original');
  const redirectedDir = path.join(root, 'redirected');
  fs.mkdirSync(fiscalDir);
  fs.mkdirSync(redirectedDir);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: path.join(fiscalDir, 'fiscal.db'),
    CDS_DB_GERENCIAL_PATH: path.join(root, 'gerencial', 'gerencial.db')
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const originalDatabase = sqlite3.Database;
  let swappedParent = false;
  sqlite3.Database = function DatabaseAfterParentSwap(filePath, ...args) {
    if (!swappedParent && path.resolve(filePath) === providers.config.fiscalPath) {
      swappedParent = true;
      fs.renameSync(fiscalDir, originalFiscalDir);
      fs.symlinkSync(redirectedDir, fiscalDir, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return new originalDatabase(filePath, ...args);
  };
  try {
    await assert.rejects(providers.fiscal.open(), { code: 'DATABASE_PARENT_PATH_CHANGED' });
  } finally {
    sqlite3.Database = originalDatabase;
  }

  assert.equal(swappedParent, true);
  assert.equal(providers.fiscal.getStatus().state, 'FAILED');
  assert.equal(providers.fiscal.getStatus().available, false);
  const redirectedDb = await openRaw(path.join(redirectedDir, 'fiscal.db'));
  try {
    assert.equal((await get(redirectedDb, 'PRAGMA application_id')).application_id, 0);
    assert.deepEqual(await all(redirectedDb, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"), []);
  } finally {
    await closeRaw(redirectedDb);
  }
});

test('mantém DB_DIR como caminho fiscal legado e mantém Gerencial separado', () => {
  const legacyDir = path.join(os.tmpdir(), 'cds-db01-legacy-config');
  const config = resolveDatabaseConfig({ env: { DB_DIR: legacyDir } });
  assert.equal(config.fiscalPath, path.join(legacyDir, 'mercadao.db'));
  assert.equal(config.legacyFiscalPath, config.fiscalPath);
  assert.notEqual(config.gerencialPath, config.fiscalPath);
  assert.equal(config.gerencialPath.startsWith(path.join(legacyDir, 'fiscal') + path.sep), false);
});

test('rejeita provider que tenta abrir o arquivo do outro papel', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-role-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'same.db');
  const baseConfig = resolveDatabaseConfig({ env: {
    CDS_DB_FISCAL_PATH: shared,
    CDS_DB_GERENCIAL_PATH: path.join(root, 'other.db')
  } });
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: shared,
    CDS_DB_GERENCIAL_PATH: path.join(root, 'other.db')
  } });
  t.after(() => providers.close());
  await providers.gerencial.open();
  await providers.gerencial.close();
  const { FiscalDatabaseProvider } = require('../../backend/databaseProviders/FiscalDatabaseProvider');
  const forged = Object.freeze({
    ...baseConfig,
    fiscalPath: baseConfig.gerencialPath,
    gerencialPath: baseConfig.fiscalPath
  });
  assert.throws(() => new FiscalDatabaseProvider(forged), TypeError);

  const swappedConfig = resolveDatabaseConfig({ env: {
    DB_DIR: root,
    CDS_DB_FISCAL_PATH: baseConfig.gerencialPath,
    CDS_DB_GERENCIAL_PATH: path.join(root, 'another.db')
  } });
  const wrongRoleProvider = new FiscalDatabaseProvider(swappedConfig);
  t.after(() => wrongRoleProvider.close());
  await assert.rejects(wrongRoleProvider.open(), { code: 'DATABASE_ROLE_MISMATCH' });
});

test('reports partial readiness and individual errors without treating absence as zero', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const initial = providers.getReadiness();
  assert.equal(initial.state, 'UNAVAILABLE');
  assert.equal(initial.stockTotalComplete, false);
  assert.equal(initial.fiscal.schemaVersion, null);
  const opening = providers.fiscal.open();
  assert.equal('connection' in providers.fiscal, false);
  assert.throws(() => providers.fiscal.execute({ type: 'select', table: 'probe' }), { code: 'DATABASE_NOT_READY' });
  await opening;
  const partial = providers.getReadiness();
  assert.equal(partial.state, 'PARTIAL');
  assert.equal(partial.operationPartial, true);
  assert.equal(partial.distributedOperationsAllowed, false);
  assert.equal(partial.gerencial.available, false);

  await providers.gerencial.open();
  assert.equal(providers.getReadiness().state, 'READY');
  await providers.gerencial.close();
  assert.equal(providers.getReadiness().state, 'PARTIAL');
});

test('trata diretório pai inválido como falha individual do provider', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-unavailable-'));
  const blockedParent = path.join(root, 'not-a-directory');
  fs.writeFileSync(blockedParent, 'file');
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: path.join(blockedParent, 'fiscal.db'),
    CDS_DB_GERENCIAL_PATH: path.join(root, 'gerencial.db')
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await assert.rejects(providers.fiscal.open());
  await providers.gerencial.open();
  const status = providers.getReadiness();
  assert.equal(status.state, 'PARTIAL');
  assert.equal(status.fiscal.available, false);
  assert.ok(status.fiscal.error);
  assert.equal(status.gerencial.available, true);
});

test('trata falha real de abertura Gerencial como parcial sem marcar o banco saudável', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-db01-ger-fail-'));
  const blockedParent = path.join(root, 'not-a-directory');
  fs.writeFileSync(blockedParent, 'file');
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: path.join(root, 'fiscal', 'fiscal.db'),
    CDS_DB_GERENCIAL_PATH: path.join(blockedParent, 'gerencial.db')
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const results = await Promise.allSettled([providers.fiscal.open(), providers.gerencial.open()]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(providers.getReadiness().state, 'PARTIAL');
  assert.equal(providers.getReadiness().fiscal.available, true);
  assert.equal(providers.getReadiness().gerencial.available, false);
  assert.ok(providers.getReadiness().gerencial.error);
});

test('cria base em caminho inexistente, identifica papel/schema e rejeita schema incompatível', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(fs.existsSync(config.fiscalPath), false);
  await providers.fiscal.open();
  assert.equal(fs.existsSync(config.fiscalPath), true);
  assert.equal(providers.fiscal.getStatus().role, 'FISCAL');
  assert.equal(providers.fiscal.getStatus().schemaVersion, 1);
  assert.equal((await providers.fiscal.checkIntegrity()).valid, true);
  await providers.fiscal.close();

  const raw = await openRaw(config.fiscalPath);
  await run(raw, 'PRAGMA user_version = 99');
  await new Promise((resolve) => raw.close(resolve));

  await assert.rejects(providers.fiscal.open(), { code: 'DATABASE_SCHEMA_INCOMPATIBLE' });
  assert.equal(providers.fiscal.getStatus().available, false);
  assert.equal(providers.fiscal.getStatus().schemaVersion, 99);
});

test('fecha e reabre conexões mantendo a identidade e valida integridade de ambos', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await Promise.all([providers.fiscal.open(), providers.gerencial.open()]);
  const fiscalId = providers.fiscal.databaseId;
  const gerencialId = providers.gerencial.databaseId;
  const integrity = await Promise.all([
    providers.fiscal.checkIntegrity(),
    providers.gerencial.checkIntegrity()
  ]);
  assert.deepEqual(integrity.map((item) => item.valid), [true, true]);

  await providers.close();
  assert.equal(providers.getReadiness().state, 'UNAVAILABLE');
  await Promise.all([providers.fiscal.open(), providers.gerencial.open()]);
  assert.equal(providers.fiscal.databaseId, fiscalId);
  assert.equal(providers.gerencial.databaseId, gerencialId);
  assert.equal(providers.getReadiness().state, 'READY');
});

test('confirma WAL, busy_timeout e foreign_keys em cada conexão', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await Promise.all([providers.fiscal.open(), providers.gerencial.open()]);

  for (const provider of [providers.fiscal, providers.gerencial]) {
    const settings = await provider.getSqliteSettings();
    assert.equal(settings.journalMode, 'wal');
    assert.equal(settings.busyTimeout, 30000);
    assert.equal(settings.foreignKeys, 1);
  }
});

test('aceita somente operações tipadas e protege projeção Gerencial contra escrita indireta', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await providers.fiscal.open();
  await providers.gerencial.open();
  assert.equal('connection' in providers.fiscal, false);
  assert.throws(() => { providers.fiscal.role = 'GERENCIAL'; }, TypeError);
  assert.throws(() => { providers.fiscal.path = providers.config.gerencialPath; }, TypeError);
  assert.throws(() => { providers.fiscal.state = 'READY'; }, TypeError);
  const prohibitedSql = [
    "ATTACH DATABASE ':memory:' AS other",
    'DETACH DATABASE other',
    "VACUUM INTO 'copy.db'",
    'PRAGMA foreign_keys=OFF',
    'PRAGMA main.[journal_mode](DELETE)',
    'SELECT 1; ATTACH DATABASE \'other.db\' AS other',
    '/*leading comment*/ PRAGMA "busy_timeout"=0'
  ];
  for (const sql of prohibitedSql) {
    assert.throws(() => providers.fiscal.execute(sql), { code: 'DATABASE_OPERATION_INVALID' });
  }
  assert.throws(() => providers.fiscal.execute({
    type: 'update', table: 'cds_database_identity', values: { role: 'GERENCIAL' }, where: { singleton: 1 }
  }), { code: 'DATABASE_SYSTEM_TABLE_WRITE_FORBIDDEN' });
  assert.throws(() => providers.fiscal.execute({
    type: 'delete', table: 'sqlite_sequence', where: { name: 'cds_database_identity' }
  }), { code: 'DATABASE_SYSTEM_TABLE_WRITE_FORBIDDEN' });
  assert.throws(() => providers.fiscal.execute({
    type: 'insert', table: 'CDS_DATABASE_IDENTITY', values: { singleton: 1 }
  }), { code: 'DATABASE_SYSTEM_TABLE_WRITE_FORBIDDEN' });
  assert.throws(() => providers.gerencial.execute({
    type: 'insert', table: 'catalogo_produtos_projecao', values: { id: 1 }
  }), { code: 'GERENCIAL_CATALOG_PROJECTION_READ_ONLY' });

  const raw = await openRaw(providers.config.gerencialPath);
  try {
    await run(raw, 'CREATE TABLE side_effect_source (id INTEGER PRIMARY KEY, value TEXT)');
    await run(raw, 'CREATE TABLE catalogo_produtos_projecao (id INTEGER PRIMARY KEY, value TEXT)');
    await run(raw, `CREATE TRIGGER side_effect_projection AFTER INSERT ON side_effect_source
      BEGIN INSERT INTO catalogo_produtos_projecao(id, value) VALUES (NEW.id, NEW.value); END`);
  } finally {
    await closeRaw(raw);
  }
  await assert.rejects(providers.gerencial.execute({
    type: 'insert', table: 'side_effect_source', values: { id: 1, value: 'indireto' }
  }), { code: 'DATABASE_TRIGGER_WRITE_REVIEW_REQUIRED' });
  const verifyRaw = await openRaw(providers.config.gerencialPath);
  try {
    assert.equal((await get(verifyRaw, 'SELECT COUNT(*) AS n FROM catalogo_produtos_projecao')).n, 0);
  } finally {
    await closeRaw(verifyRaw);
  }
});

test('não fica READY quando WAL retorna um modo diferente', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const originalGet = sqlite3.Database.prototype.get;
  sqlite3.Database.prototype.get = function simulateWalRefusal(sql, ...args) {
    if (sql === 'PRAGMA journal_mode = WAL') {
      const callback = args.at(-1);
      process.nextTick(() => callback.call(this, null, { journal_mode: 'delete' }));
      return this;
    }
    return originalGet.call(this, sql, ...args);
  };
  try {
    await assert.rejects(providers.fiscal.open(), { code: 'DATABASE_WAL_MODE_UNAVAILABLE' });
  } finally {
    sqlite3.Database.prototype.get = originalGet;
  }
  assert.equal(providers.fiscal.getStatus().state, 'FAILED');
  assert.equal(providers.fiscal.getStatus().available, false);

  const raw = await openRaw(config.fiscalPath);
  const tables = await get(raw, "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const userVersion = await get(raw, 'PRAGMA user_version');
  await new Promise((resolve, reject) => raw.close((error) => error ? reject(error) : resolve()));
  assert.equal(tables.count, 0);
  assert.equal(userVersion.user_version, 0);
});

test('preserva o estado FAILED e permite retry após falha intermediária da inicialização', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const originalRandomUUID = crypto.randomUUID;
  crypto.randomUUID = () => { throw new Error('falha injetada após CREATE TABLE'); };
  try {
    await assert.rejects(providers.fiscal.open(), /falha injetada/);
  } finally {
    crypto.randomUUID = originalRandomUUID;
  }
  assert.equal(providers.fiscal.getStatus().state, 'FAILED');

  const raw = await openRaw(config.fiscalPath);
  const tables = await all(raw, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const appId = await get(raw, 'PRAGMA application_id');
  const userVersion = await get(raw, 'PRAGMA user_version');
  await new Promise((resolve, reject) => raw.close((error) => error ? reject(error) : resolve()));
  assert.deepEqual(tables, []);
  assert.equal(appId.application_id, 0);
  assert.equal(userVersion.user_version, 0);

  await providers.fiscal.open();
  assert.equal(providers.fiscal.getStatus().state, 'READY');
});

test('serializa abertura concorrente de instâncias distintas para o mesmo arquivo', async (t) => {
  const { config, root } = isolatedConfig(t);
  const { FiscalDatabaseProvider } = require('../../backend/databaseProviders/FiscalDatabaseProvider');
  const first = new FiscalDatabaseProvider(config);
  const second = new FiscalDatabaseProvider(config);
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const results = await Promise.allSettled([first.open(), second.open()]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'DATABASE_PROVIDER_PATH_COLLISION');
  assert.equal(first.getStatus().state, 'READY');
  assert.notEqual(second.getStatus().state, 'READY');
});

test('aguarda abertura em andamento antes de fechar e permite nova abertura após o fechamento', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const opening = providers.fiscal.open();
  assert.equal(opening, providers.fiscal.open());
  const closing = providers.fiscal.close();
  await Promise.all([opening, closing]);
  assert.equal(providers.fiscal.getStatus().state, 'CLOSED');
  await providers.fiscal.open();
  assert.equal(providers.fiscal.getStatus().state, 'READY');
});

test('close concorrente compartilha encerramento e bloqueia operações enquanto fecha', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await providers.fiscal.open();
  const closing = providers.fiscal.close();
  assert.equal(closing, providers.fiscal.close());
  assert.throws(() => providers.fiscal.execute({ type: 'select', table: 'probe' }), { code: 'DATABASE_NOT_READY' });
  await closing;
  assert.equal(providers.fiscal.getStatus().state, 'CLOSED');
});

test('não declara CLOSED quando o callback de fechamento falha e permite nova tentativa', async (t) => {
  const { config, root } = isolatedConfig(t);
  const providers = createDatabaseProviders({ env: {
    CDS_DB_FISCAL_PATH: config.fiscalPath,
    CDS_DB_GERENCIAL_PATH: config.gerencialPath
  } });
  t.after(async () => {
    await providers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await providers.fiscal.open();

  const originalClose = sqlite3.Database.prototype.close;
  sqlite3.Database.prototype.close = function simulateCloseFailure(callback) {
    process.nextTick(() => callback.call(this, Object.assign(new Error('falha injetada no close'), {
      code: 'SQLITE_CLOSE_TEST_FAILURE'
    })));
    return this;
  };
  try {
    const closing = providers.fiscal.close();
    assert.equal(closing, providers.fiscal.close());
    await assert.rejects(closing, { code: 'SQLITE_CLOSE_TEST_FAILURE' });
  } finally {
    sqlite3.Database.prototype.close = originalClose;
  }
  assert.equal(providers.fiscal.getStatus().state, 'FAILED');
  assert.equal(providers.fiscal.getStatus().available, false);
  await providers.fiscal.close();
  assert.equal(providers.fiscal.getStatus().state, 'CLOSED');
});

test('publica contrato de projeção de catálogo somente leitura e controle de versão', () => {
  assert.equal(CATALOG_PROJECTION_CONTRACT.sourceRole, 'FISCAL');
  assert.equal(CATALOG_PROJECTION_CONTRACT.consumerRole, 'GERENCIAL');
  assert.equal(CATALOG_PROJECTION_CONTRACT.writesAllowedInGerencial, false);
  assert.deepEqual(assertProjectionFreshness({ sourceVersion: 8, projectionSourceVersion: 6 }), {
    current: false,
    sourceVersion: 8,
    projectionSourceVersion: 6,
    lag: 2
  });
  assert.throws(() => assertProjectionFreshness({ sourceVersion: -1, projectionSourceVersion: 0 }), {
    code: 'CATALOG_PROJECTION_VERSION_INVALID'
  });
});
