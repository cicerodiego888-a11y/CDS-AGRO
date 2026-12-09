'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolverCaminhoBanco } = require('../diagnostics/databasePath');

const validatedConfigs = new WeakSet();

function normalizedPath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canonicalTargetPath(filePath, visited = new Set()) {
  const resolved = path.resolve(filePath);
  let current = resolved;
  const suffix = [];

  while (true) {
    if (visited.has(current)) {
      const error = new Error(`Não foi possível resolver o caminho físico: ${filePath}`);
      error.code = 'DATABASE_PATH_ALIAS_UNRESOLVABLE';
      throw error;
    }
    visited.add(current);

    try {
      const realCurrent = fs.realpathSync.native(current);
      return path.resolve(realCurrent, ...suffix.slice().reverse());
    } catch (_error) {
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          const targetPath = path.isAbsolute(linkTarget)
            ? linkTarget
            : path.resolve(path.dirname(current), linkTarget);
          return canonicalTargetPath(path.resolve(targetPath, ...suffix.slice().reverse()), visited);
        }
      } catch (_lstatError) {
        // O componente pode ainda não existir; sobe até o ancestral existente mais próximo.
      }

      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function physicalPathKeys(filePath) {
  const targetPath = canonicalTargetPath(filePath);
  const keys = [`path:${normalizedPath(targetPath)}`];
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) keys.push(`file:${stat.dev}:${stat.ino}`);
  } catch (_error) {
    // Caminhos novos são comparados pelo destino canônico, sem criar diretórios/arquivos.
  }
  return keys;
}

function physicalPathKey(filePath) {
  return physicalPathKeys(filePath)[0];
}

function pathsReferToSameFile(left, right) {
  const leftKeys = new Set(physicalPathKeys(left));
  return physicalPathKeys(right).some((key) => leftKeys.has(key));
}

function isWithin(candidatePath, parentPath) {
  const candidate = canonicalTargetPath(candidatePath);
  const parent = canonicalTargetPath(parentPath);
  const relative = path.relative(parent, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`));
}

function assertDistinctDatabasePaths(fiscalPath, gerencialPath) {
  if (pathsReferToSameFile(fiscalPath, gerencialPath)) {
    const error = new Error('Os caminhos dos bancos Fiscal e Gerencial devem apontar para arquivos distintos.');
    error.code = 'DATABASE_PATHS_MUST_BE_DISTINCT';
    throw error;
  }
  return true;
}

function resolveDatabaseConfig({ env = process.env, tempDir = os.tmpdir() } = {}) {
  const fiscalConfiguredPath = path.resolve(env.CDS_DB_FISCAL_PATH || resolverCaminhoBanco({
    env,
    diretorioTemporario: tempDir
  }));
  // Guarda o destino físico resolvido, não o alias que pode ser trocado após validação.
  const fiscalPath = canonicalTargetPath(fiscalConfiguredPath);

  // O default é separado do DB_DIR/fiscal, diretório usado para documentos fiscais.
  const legacyDbDir = path.resolve(env.DB_DIR || path.dirname(fiscalPath));
  const gerencialConfiguredPath = path.resolve(
    env.CDS_DB_GERENCIAL_PATH
      || path.join(legacyDbDir, 'gerencial', 'mercadao-gerencial.db')
  );
  const gerencialPath = canonicalTargetPath(gerencialConfiguredPath);
  const documentsFiscalDir = canonicalTargetPath(path.resolve(
    env.CDS_FISCAL_DOCUMENTS_DIR || path.join(legacyDbDir, 'fiscal')
  ));

  assertDistinctDatabasePaths(fiscalPath, gerencialPath);

  if (isWithin(gerencialPath, documentsFiscalDir)) {
    const error = new Error('O banco Gerencial não pode ser armazenado no diretório de documentos fiscais.');
    error.code = 'GERENCIAL_DATABASE_IN_FISCAL_DOCUMENTS_DIR';
    throw error;
  }

  const config = Object.freeze({
    fiscalPath,
    gerencialPath,
    legacyFiscalPath: resolverCaminhoBanco({ env, diretorioTemporario: tempDir }),
    documentsFiscalDir,
    tempDir: path.resolve(tempDir)
  });
  validatedConfigs.add(config);
  return config;
}

function isValidatedDatabaseConfig(config) {
  return Boolean(config && validatedConfigs.has(config));
}

module.exports = {
  resolveDatabaseConfig,
  isValidatedDatabaseConfig,
  assertDistinctDatabasePaths,
  physicalPathKey,
  physicalPathKeys,
  canonicalTargetPath
};
