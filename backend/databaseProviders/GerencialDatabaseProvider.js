'use strict';

const { DatabaseProvider } = require('./DatabaseProvider');

class GerencialDatabaseProvider extends DatabaseProvider {
  constructor(config) {
    super({ role: 'GERENCIAL', config });
  }
}

module.exports = { GerencialDatabaseProvider };
