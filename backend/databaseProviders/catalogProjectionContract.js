'use strict';

// Contrato reservado para uma etapa futura. Esta fundação não cria nem atualiza projeções.
const CATALOG_PROJECTION_CONTRACT = Object.freeze({
  sourceRole: 'FISCAL',
  consumerRole: 'GERENCIAL',
  sourceOfTruth: 'FISCAL',
  projectionName: 'catalogo_produtos_projecao',
  projectionAccess: 'READ_ONLY',
  versionFields: Object.freeze(['source_version', 'projection_version', 'updated_at']),
  writesAllowedInGerencial: false
});

function assertProjectionFreshness({ sourceVersion, projectionSourceVersion }) {
  const source = Number(sourceVersion);
  const projected = Number(projectionSourceVersion);
  if (!Number.isSafeInteger(source) || !Number.isSafeInteger(projected) || source < 0 || projected < 0) {
    const error = new TypeError('Versões de catálogo devem ser inteiros não negativos.');
    error.code = 'CATALOG_PROJECTION_VERSION_INVALID';
    throw error;
  }
  return {
    current: source === projected,
    sourceVersion: source,
    projectionSourceVersion: projected,
    lag: Math.max(0, source - projected)
  };
}

module.exports = { CATALOG_PROJECTION_CONTRACT, assertProjectionFreshness };
