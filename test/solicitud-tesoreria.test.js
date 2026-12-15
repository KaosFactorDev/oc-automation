'use strict';
/**
 * Pruebas del cuerpo que el ERP manda a tesorería (npm test). T-151: el código
 * KP del proyecto viaja al lado del UUID de KAOS, y es opcional.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { camposProyecto, nuevaSolicitud } = require('../src/solicitudTesoreria');

const ID = '00000000-0000-4000-a000-000000000101';

describe('solicitudTesoreria.camposProyecto', () => {
  it('manda el UUID y el código del proyecto', () => {
    assert.deepEqual(camposProyecto({ id: ID, codigo: 'KP-XJPQNZ' }), { proyecto_id: ID, project_code: 'KP-XJPQNZ' });
  });

  it('sin código manda solo el UUID', () => {
    assert.deepEqual(camposProyecto({ id: ID, codigo: null }), { proyecto_id: ID });
    assert.deepEqual(camposProyecto({ id: ID, codigo: '  ' }), { proyecto_id: ID });
  });

  it('sin proyecto no manda nada', () => {
    assert.deepEqual(camposProyecto(null), {});
  });
});

describe('solicitudTesoreria.nuevaSolicitud', () => {
  it('arma la solicitud de una OC con el código del proyecto', () => {
    const cuerpo = nuevaSolicitud({
      proyecto: { id: ID, codigo: 'KP-XJPQNZ' },
      oc: { proveedorNombre: ' Proveedor Ficticio ', proveedorNit: '000.123-4', total: '1500' },
      concepto: 'Compra de prueba',
      numeroOC: 'OC-0042',
      solicitadoPor: 'compras@ejemplo.invalid',
    });
    assert.deepEqual(cuerpo, {
      proyecto_id: ID,
      project_code: 'KP-XJPQNZ',
      nombre: 'Proveedor Ficticio',
      nit: '000.123-4',
      concepto: 'Compra de prueba',
      total: 1500,
      orden_compra: 'OC-0042',
      solicitado_por: 'compras@ejemplo.invalid',
    });
  });
});
