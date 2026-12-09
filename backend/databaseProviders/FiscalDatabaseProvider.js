'use strict';

const { DatabaseProvider } = require('./DatabaseProvider');

class FiscalDatabaseProvider extends DatabaseProvider {
  constructor(config) {
    super({ role: 'FISCAL', config });
  }
}

module.exports = { FiscalDatabaseProvider };
