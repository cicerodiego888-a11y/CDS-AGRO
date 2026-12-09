'use strict';

const { resolveDatabaseConfig } = require('./config');
const { FiscalDatabaseProvider } = require('./FiscalDatabaseProvider');
const { GerencialDatabaseProvider } = require('./GerencialDatabaseProvider');
const { getAggregateReadiness } = require('./readiness');
const catalogProjection = require('./catalogProjectionContract');

function createDatabaseProviders(options) {
  const config = resolveDatabaseConfig(options);
  return {
    config,
    fiscal: new FiscalDatabaseProvider(config),
    gerencial: new GerencialDatabaseProvider(config),
    getReadiness() {
      return getAggregateReadiness({ fiscal: this.fiscal, gerencial: this.gerencial });
    },
    async close() {
      await Promise.all([this.fiscal.close(), this.gerencial.close()]);
    }
  };
}

module.exports = {
  createDatabaseProviders,
  resolveDatabaseConfig,
  FiscalDatabaseProvider,
  GerencialDatabaseProvider,
  getAggregateReadiness,
  ...catalogProjection
};
