'use strict';

function getAggregateReadiness({ fiscal, gerencial }) {
  const fiscalStatus = fiscal.getStatus();
  const gerencialStatus = gerencial.getStatus();
  const bothAvailable = fiscalStatus.available && gerencialStatus.available;
  const oneAvailable = fiscalStatus.available !== gerencialStatus.available;

  return {
    state: bothAvailable ? 'READY' : (oneAvailable ? 'PARTIAL' : 'UNAVAILABLE'),
    available: bothAvailable,
    operationPartial: oneAvailable,
    distributedOperationsAllowed: bothAvailable,
    stockTotalComplete: bothAvailable,
    fiscal: fiscalStatus,
    gerencial: gerencialStatus
  };
}

module.exports = { getAggregateReadiness };
