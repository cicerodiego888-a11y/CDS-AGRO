'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const {
  assertDistinctDatabasePaths,
  isValidatedDatabaseConfig,
  physicalPathKeys,
  canonicalTargetPath
} = require('./config');

const SCHEMA_VERSION = 1;
const SQLITE_OPEN_NOFOLLOW = 0x01000000;
const APP_ID_BY_ROLE = Object.freeze({ FISCAL: 1128552006, GERENCIAL: 1128552007 });
const openedDatabasePaths = new Map();

function sqliteRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(error) {
      if (error) return reject(error);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function sqliteGet(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
}

function sqliteAll(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
  });
}

function closeConnection(db) {
  if (!db) return Promise.resolve();
  return new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  });
}

function quoteIdentifier(identifier) {
  if (typeof identifier !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    const error = new TypeError('Identificador SQLite inválido para operação tipada.');
    error.code = 'DATABASE_OPERATION_INVALID_IDENTIFIER';
    throw error;
  }
  return `"${identifier}"`;
}

function normalizeRecord(record, label) {
  if (!record || typeof record !== 'object' || Array.isArray(record)
      || (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null)) {
    const error = new TypeError(`${label} deve ser um objeto simples.`);
    error.code = 'DATABASE_OPERATION_INVALID';
    throw error;
  }
  const entries = Object.entries(record);
  if (entries.length === 0) {
    const error = new TypeError(`${label} não pode ser vazio.`);
    error.code = 'DATABASE_OPERATION_INVALID';
    throw error;
  }
  return entries;
}

function buildPredicate(where, required = false) {
  if (where === undefined && !required) return { sql: '', params: [] };
  const entries = normalizeRecord(where, 'Filtro');
  const clauses = [];
  const params = [];
  for (const [column, value] of entries) {
    const quoted = quoteIdentifier(column);
    if (value === null) clauses.push(`${quoted} IS NULL`);
    else {
      clauses.push(`${quoted} = ?`);
      params.push(value);
    }
  }
  return { sql: ` WHERE ${clauses.join(' AND ')}`, params };
}

function buildTypedOperation(operation, role) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)
      || typeof operation.type !== 'string') {
    const error = new TypeError('O provider aceita somente operações tipadas, não SQL arbitrário.');
    error.code = 'DATABASE_OPERATION_INVALID';
    throw error;
  }
  const table = quoteIdentifier(operation.table);
  const isProjection = operation.table.toLowerCase() === 'catalogo_produtos_projecao';
  const normalizedTable = operation.table.toLowerCase();
  if (operation.type !== 'select'
      && (normalizedTable === 'cds_database_identity' || normalizedTable.startsWith('sqlite_'))) {
    const error = new Error('Tabelas internas do SQLite e de identidade não aceitam escrita pela API tipada.');
    error.code = 'DATABASE_SYSTEM_TABLE_WRITE_FORBIDDEN';
    throw error;
  }
  if (role === 'GERENCIAL' && isProjection && operation.type !== 'select') {
    const error = new Error('A projeção do catálogo no Gerencial é somente leitura.');
    error.code = 'GERENCIAL_CATALOG_PROJECTION_READ_ONLY';
    throw error;
  }

  if (operation.type === 'insert') {
    const entries = normalizeRecord(operation.values, 'Valores');
    const columns = entries.map(([name]) => quoteIdentifier(name));
    return {
      method: 'run',
      sql: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      params: entries.map(([, value]) => value)
    };
  }

  if (operation.type === 'select') {
    const columns = operation.columns === undefined ? ['*'] : operation.columns;
    if (!Array.isArray(columns) || columns.length === 0
        || (columns.includes('*') && columns.length !== 1)) {
      const error = new TypeError('A seleção exige uma lista válida de colunas.');
      error.code = 'DATABASE_OPERATION_INVALID';
      throw error;
    }
    const selected = columns[0] === '*' ? '*' : columns.map(quoteIdentifier).join(', ');
    const predicate = buildPredicate(operation.where);
    let order = '';
    if (operation.orderBy !== undefined) {
      if (!Array.isArray(operation.orderBy)) {
        const error = new TypeError('orderBy deve ser uma lista de colunas tipadas.');
        error.code = 'DATABASE_OPERATION_INVALID';
        throw error;
      }
      order = ` ORDER BY ${operation.orderBy.map((item) => {
        if (!item || typeof item !== 'object') throw Object.assign(new TypeError('Ordenação inválida.'), { code: 'DATABASE_OPERATION_INVALID' });
        const direction = String(item.direction || 'ASC').toUpperCase();
        if (direction !== 'ASC' && direction !== 'DESC') throw Object.assign(new TypeError('Direção de ordenação inválida.'), { code: 'DATABASE_OPERATION_INVALID' });
        return `${quoteIdentifier(item.column)} ${direction}`;
      }).join(', ')}`;
    }
    let limit = '';
    if (operation.limit !== undefined) {
      if (!Number.isSafeInteger(operation.limit) || operation.limit < 1) {
        const error = new TypeError('limit deve ser inteiro positivo.');
        error.code = 'DATABASE_OPERATION_INVALID';
        throw error;
      }
      limit = ' LIMIT ?';
      predicate.params.push(operation.limit);
    }
    return { method: 'all', sql: `SELECT ${selected} FROM ${table}${predicate.sql}${order}${limit}`, params: predicate.params };
  }

  if (operation.type === 'update') {
    const values = normalizeRecord(operation.values, 'Valores');
    const predicate = buildPredicate(operation.where, true);
    const assignments = values.map(([name]) => `${quoteIdentifier(name)} = ?`);
    return {
      method: 'run',
      sql: `UPDATE ${table} SET ${assignments.join(', ')}${predicate.sql}`,
      params: [...values.map(([, value]) => value), ...predicate.params]
    };
  }

  if (operation.type === 'delete') {
    const predicate = buildPredicate(operation.where, true);
    return { method: 'run', sql: `DELETE FROM ${table}${predicate.sql}`, params: predicate.params };
  }

  const error = new TypeError(`Tipo de operação tipada não suportado: ${operation.type}`);
  error.code = 'DATABASE_OPERATION_INVALID';
  throw error;
}

function openSqlite(filePath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(
      filePath,
      sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE | SQLITE_OPEN_NOFOLLOW,
      (error) => error ? reject(error) : resolve(db)
    );
  });
}

class DatabaseProvider {
  #connection = null;
  #openPromise = null;
  #closePromise = null;
  #closeAfterOpenPromise = null;
  #identityKeys = [];
  #expectedParentIdentity = null;
  #activeOperations = 0;
  #idleWaiters = [];
  #role;
  #path;
  #otherPath;
  #config;
  #state = 'CLOSED';
  #schemaVersion = null;
  #databaseId = null;
  #integrity = null;
  #lastError = null;

  constructor({ role, config }) {
    if (!isValidatedDatabaseConfig(config)) {
      throw new TypeError('DatabaseProvider exige a configuração autenticada por resolveDatabaseConfig().');
    }
    if (!Object.prototype.hasOwnProperty.call(APP_ID_BY_ROLE, role)) {
      throw new TypeError(`Papel de banco inválido: ${role}`);
    }

    this.#role = role;
    this.#path = role === 'FISCAL' ? config.fiscalPath : config.gerencialPath;
    this.#otherPath = role === 'FISCAL' ? config.gerencialPath : config.fiscalPath;
    this.#config = config;
  }

  get role() { return this.#role; }
  get path() { return this.#path; }
  get state() { return this.#state; }
  get schemaVersion() { return this.#schemaVersion; }
  get databaseId() { return this.#databaseId; }
  get integrity() { return this.#integrity; }

  open() {
    if (this.#closePromise) return this.#closePromise.then(() => this.open());
    if (this.#closeAfterOpenPromise) return this.#closeAfterOpenPromise.then(() => this.open());
    if (this.#openPromise) return this.#openPromise;
    if (this.#state === 'READY') return Promise.resolve(this);

    this.#state = 'OPENING';
    this.#lastError = null;
    this.#schemaVersion = null;
    this.#databaseId = null;
    this.#integrity = null;

    this.#openPromise = this.#open().then(() => {
      this.#state = 'READY';
      return this;
    }).catch(async (error) => {
      this.#lastError = error;
      this.#state = 'FAILED';
      try {
        await closeConnection(this.#connection);
        this.#connection = null;
        this.#releaseIdentity();
      } catch (closeError) {
        error.cleanupError = closeError;
      }
      throw error;
    }).finally(() => {
      this.#openPromise = null;
    });
    return this.#openPromise;
  }

  async #open() {
    // Revalida aliases antes de criar diretórios/arquivos; repete após mkdir para reduzir TOCTOU.
    assertDistinctDatabasePaths(this.#config.fiscalPath, this.#config.gerencialPath);
    fs.mkdirSync(path.dirname(this.#path), { recursive: true });
    assertDistinctDatabasePaths(this.#config.fiscalPath, this.#config.gerencialPath);

    const identityKeys = physicalPathKeys(this.#path);
    if (identityKeys.some((identityKey) => openedDatabasePaths.has(identityKey))) {
      const error = new Error('Já existe um provider aberto para este arquivo SQLite.');
      error.code = 'DATABASE_PROVIDER_PATH_COLLISION';
      throw error;
    }
    for (const identityKey of identityKeys) openedDatabasePaths.set(identityKey, this);
    this.#identityKeys = identityKeys;

    const parentPath = path.dirname(this.#path);
    const parentStat = fs.statSync(parentPath);
    if (!parentStat.isDirectory()) {
      const error = new Error(`O diretório do banco ${this.#role} não é um diretório físico.`);
      error.code = 'DATABASE_PARENT_NOT_DIRECTORY';
      throw error;
    }
    this.#expectedParentIdentity = `${parentStat.dev}:${parentStat.ino}`;

    this.#connection = await openSqlite(this.#path);
    await this.#validateOpenedDatabasePath();
    await sqliteRun(this.#connection, 'PRAGMA busy_timeout = 30000');
    await sqliteRun(this.#connection, 'PRAGMA foreign_keys = ON');
    const timeoutRow = await sqliteGet(this.#connection, 'PRAGMA busy_timeout');
    const foreignKeysRow = await sqliteGet(this.#connection, 'PRAGMA foreign_keys');
    const timeout = Number(Object.values(timeoutRow || {})[0] || 0);
    const foreignKeys = Number(Object.values(foreignKeysRow || {})[0] || 0);
    if (timeout !== 30000 || foreignKeys !== 1) {
      const error = new Error(`PRAGMAs SQLite obrigatórios não foram aplicados para ${this.#role}.`);
      error.code = 'DATABASE_PRAGMA_CONFIGURATION_FAILED';
      error.timeout = timeout;
      error.foreignKeys = foreignKeys;
      throw error;
    }
    await this.#checkIntegrityDuringOpen();

    // Rejeita base legada/incompatível antes de mudar modo de journal ou schema.
    await this.#validateIdentityState();
    const wal = await sqliteGet(this.#connection, 'PRAGMA journal_mode = WAL');
    const journalMode = String(Object.values(wal || {})[0] || '').toLowerCase();
    if (journalMode !== 'wal') {
      const error = new Error(`SQLite recusou WAL para ${this.#role}; modo efetivo: ${journalMode || 'indefinido'}.`);
      error.code = 'DATABASE_WAL_MODE_UNAVAILABLE';
      error.journalMode = journalMode || null;
      throw error;
    }

    // Revalida sob lock transacional para tolerar inicializações concorrentes do mesmo arquivo.
    await sqliteRun(this.#connection, 'BEGIN IMMEDIATE');
    try {
      const identity = await this.#validateIdentityState();
      if (!identity.exists) await this.#initializeIdentity();
      await sqliteRun(this.#connection, 'COMMIT');
    } catch (error) {
      try {
        await sqliteRun(this.#connection, 'ROLLBACK');
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }

    // Lê a identidade já confirmada na transação para expor diagnóstico consistente.
    const identity = await sqliteGet(
      this.#connection,
      'SELECT database_id, schema_version FROM cds_database_identity WHERE singleton = 1'
    );
    this.#databaseId = identity.database_id;
    this.#schemaVersion = Number(identity.schema_version);
  }

  async #validateOpenedDatabasePath() {
    const databases = await sqliteAll(this.#connection, 'PRAGMA database_list');
    const main = databases.find((database) => database.name === 'main');
    if (!main || !main.file) {
      const error = new Error(`SQLite não informou o arquivo principal aberto para ${this.#role}.`);
      error.code = 'DATABASE_OPENED_PATH_UNVERIFIABLE';
      throw error;
    }
    const expectedPath = canonicalTargetPath(this.#path);
    const openedPath = canonicalTargetPath(main.file);
    const openedParentStat = fs.statSync(path.dirname(openedPath));
    const openedParentIdentity = `${openedParentStat.dev}:${openedParentStat.ino}`;
    if (openedParentIdentity !== this.#expectedParentIdentity) {
      const error = new Error(`O diretório físico do banco ${this.#role} mudou durante a abertura.`);
      error.code = 'DATABASE_PARENT_PATH_CHANGED';
      error.expectedParentIdentity = this.#expectedParentIdentity;
      error.openedParentIdentity = openedParentIdentity;
      throw error;
    }
    const expectedKeys = new Set(physicalPathKeys(expectedPath));
    const openedKeys = physicalPathKeys(openedPath);
    if (!openedKeys.some((key) => expectedKeys.has(key))) {
      const error = new Error(`O arquivo aberto pelo SQLite não corresponde ao destino validado de ${this.#role}.`);
      error.code = 'DATABASE_OPENED_PATH_MISMATCH';
      error.expectedPath = expectedPath;
      error.openedPath = openedPath;
      throw error;
    }
  }

  async #checkIntegrityDuringOpen() {
    const rows = await sqliteAll(this.#connection, 'PRAGMA integrity_check');
    const values = rows.map((row) => Object.values(row)[0]);
    if (values.length !== 1 || values[0] !== 'ok') {
      const error = new Error(`Integridade SQLite inválida para o banco ${this.#role}.`);
      error.code = 'DATABASE_INTEGRITY_FAILED';
      error.integrity = values;
      throw error;
    }
    this.#integrity = 'ok';
  }

  async #validateIdentityState() {
    const appIdRow = await sqliteGet(this.#connection, 'PRAGMA application_id');
    const appId = Number(Object.values(appIdRow || {})[0] || 0);
    const versionRow = await sqliteGet(this.#connection, 'PRAGMA user_version');
    const userVersion = Number(Object.values(versionRow || {})[0] || 0);
    const tables = await sqliteAll(
      this.#connection,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    );
    const hasIdentityTable = tables.some((table) => table.name === 'cds_database_identity');

    if (!hasIdentityTable) {
      if (tables.length > 0) {
        const error = new Error(`O arquivo em ${this.#role} contém tabelas sem identidade CDS; abertura recusada.`);
        error.code = 'DATABASE_IDENTITY_MISSING';
        throw error;
      }
      if (appId !== 0 || userVersion !== 0) {
        const error = new Error(`Base vazia com metadados SQLite inesperados para ${this.#role}.`);
        error.code = 'DATABASE_SCHEMA_INCOMPATIBLE';
        error.expectedVersion = SCHEMA_VERSION;
        error.userVersion = userVersion;
        throw error;
      }
      return { exists: false };
    }

    if (appId !== APP_ID_BY_ROLE[this.#role]) {
      const error = new Error(`application_id não corresponde ao provider ${this.#role}.`);
      error.code = 'DATABASE_ROLE_MISMATCH';
      throw error;
    }
    const identity = await sqliteGet(
      this.#connection,
      'SELECT role, database_id, schema_version FROM cds_database_identity WHERE singleton = 1'
    );
    if (!identity || identity.role !== this.#role) {
      const error = new Error(`Identidade armazenada não corresponde ao provider ${this.#role}.`);
      error.code = 'DATABASE_ROLE_MISMATCH';
      throw error;
    }
    if (Number(identity.schema_version) !== SCHEMA_VERSION || userVersion !== SCHEMA_VERSION) {
      this.#schemaVersion = userVersion;
      const error = new Error(
        `Schema incompatível em ${this.#role}: esperado ${SCHEMA_VERSION}, `
        + `identidade=${identity.schema_version}, user_version=${userVersion}.`
      );
      error.code = 'DATABASE_SCHEMA_INCOMPATIBLE';
      error.expectedVersion = SCHEMA_VERSION;
      error.identityVersion = Number(identity.schema_version);
      error.userVersion = userVersion;
      throw error;
    }
    return { exists: true, identity };
  }

  async #initializeIdentity() {
    await sqliteRun(this.#connection, `
      CREATE TABLE cds_database_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        role TEXT NOT NULL CHECK (role IN ('FISCAL', 'GERENCIAL')),
        database_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    const databaseId = crypto.randomUUID();
    await sqliteRun(this.#connection, `
      INSERT INTO cds_database_identity
        (singleton, role, database_id, schema_version, created_at)
      VALUES (1, ?, ?, ?, ?)
    `, [this.#role, databaseId, SCHEMA_VERSION, new Date().toISOString()]);
    await sqliteRun(this.#connection, `PRAGMA application_id = ${APP_ID_BY_ROLE[this.#role]}`);
    await sqliteRun(this.#connection, `PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  #assertReady() {
    if (this.#state !== 'READY' || !this.#connection) {
      const error = new Error(`Banco ${this.#role} não está pronto.`);
      error.code = 'DATABASE_NOT_READY';
      throw error;
    }
  }

  #trackOperation(operation) {
    this.#assertReady();
    this.#activeOperations += 1;
    return Promise.resolve().then(operation).finally(() => {
      this.#activeOperations -= 1;
      if (this.#activeOperations === 0) {
        for (const resolve of this.#idleWaiters.splice(0)) resolve();
      }
    });
  }

  #waitForIdle() {
    if (this.#activeOperations === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  execute(operation) {
    const plan = buildTypedOperation(operation, this.#role);
    return this.#trackOperation(async () => {
      if (plan.method !== 'run') return sqliteAll(this.#connection, plan.sql, plan.params);

      // Sem authorizer no binding disponível, serializa a verificação e a escrita
      // para impedir efeitos de triggers criados concorrentemente.
      await sqliteRun(this.#connection, 'BEGIN IMMEDIATE');
      try {
        const trigger = await sqliteGet(
          this.#connection,
          "SELECT name FROM sqlite_master WHERE type = 'trigger' LIMIT 1"
        );
        if (trigger) {
          const error = new Error('Escrita bloqueada enquanto existirem triggers não autorizados.');
          error.code = 'DATABASE_TRIGGER_WRITE_REVIEW_REQUIRED';
          throw error;
        }
        const result = await sqliteRun(this.#connection, plan.sql, plan.params);
        await sqliteRun(this.#connection, 'COMMIT');
        return result;
      } catch (error) {
        try {
          await sqliteRun(this.#connection, 'ROLLBACK');
        } catch (rollbackError) {
          error.rollbackError = rollbackError;
        }
        throw error;
      }
    });
  }

  getSqliteSettings() {
    return this.#trackOperation(async () => {
      const [journalMode, busyTimeout, foreignKeys] = await Promise.all([
        sqliteGet(this.#connection, 'PRAGMA journal_mode'),
        sqliteGet(this.#connection, 'PRAGMA busy_timeout'),
        sqliteGet(this.#connection, 'PRAGMA foreign_keys')
      ]);
      return {
        journalMode: String(Object.values(journalMode || {})[0] || '').toLowerCase(),
        busyTimeout: Number(Object.values(busyTimeout || {})[0] || 0),
        foreignKeys: Number(Object.values(foreignKeys || {})[0] || 0)
      };
    });
  }

  checkIntegrity() {
    return this.#trackOperation(async () => {
      try {
      const rows = await sqliteAll(this.#connection, 'PRAGMA integrity_check');
      const values = rows.map((row) => Object.values(row)[0]);
      const valid = values.length === 1 && values[0] === 'ok';
      this.#integrity = valid ? 'ok' : 'failed';
      if (!valid) {
        this.#state = 'DEGRADED';
        this.#lastError = Object.assign(
          new Error(`Verificação de integridade falhou no banco ${this.#role}.`),
          { code: 'DATABASE_INTEGRITY_FAILED', integrity: values }
        );
      }
      return { valid, result: values };
    } catch (error) {
      this.#integrity = 'failed';
      this.#state = 'DEGRADED';
      this.#lastError = error;
      throw error;
      }
    });
  }

  getStatus() {
    return {
      role: this.#role,
      available: this.#state === 'READY',
      state: this.#state,
      path: this.#path,
      databaseId: this.#databaseId,
      schemaVersion: this.#schemaVersion,
      integrity: this.#integrity,
      error: this.#lastError ? {
        code: this.#lastError.code || 'DATABASE_PROVIDER_ERROR',
        message: this.#lastError.message
      } : null
    };
  }

  #releaseIdentity() {
    for (const identityKey of this.#identityKeys) {
      if (openedDatabasePaths.get(identityKey) === this) openedDatabasePaths.delete(identityKey);
    }
    this.#identityKeys = [];
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    if (this.#openPromise) {
      if (!this.#closeAfterOpenPromise) {
        this.#closeAfterOpenPromise = this.#openPromise.catch(() => {}).then(() => this.close())
          .finally(() => { this.#closeAfterOpenPromise = null; });
      }
      return this.#closeAfterOpenPromise;
    }
    if (!this.#connection) {
      this.#state = 'CLOSED';
      return Promise.resolve();
    }

    this.#state = 'CLOSING';
    const connection = this.#connection;
    this.#closePromise = this.#waitForIdle().then(() => closeConnection(connection)).then(() => {
      this.#connection = null;
      this.#state = 'CLOSED';
      this.#releaseIdentity();
    }).catch((error) => {
      this.#state = 'FAILED';
      this.#lastError = error;
      throw error;
    }).finally(() => {
      this.#closePromise = null;
    });
    return this.#closePromise;
  }
}

module.exports = { DatabaseProvider, SCHEMA_VERSION };
