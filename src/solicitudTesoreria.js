'use strict';
/**
 * solicitudTesoreria.js — El cuerpo que el ERP manda a tesorería (Cash_Flow,
 * Edge Function solicitudes-externas) al crear o corregir una solicitud de pago.
 *
 * T-151 (ADR-001 de kaos-webapp): entre servicios la llave del proyecto es el
 * UUID de KAOS, y `project_code` (KP-XXXXXX) viaja al lado para que lo lean las
 * personas. Es opcional: si el espejo del ERP no tiene el código, no se manda y
 * Cash_Flow lo toma de KAOS.
 */

/** proyecto_id y, si se conoce, project_code de un proyecto del espejo de KAOS. */
function camposProyecto(kaos) {
  if (!kaos || !kaos.id) return {};
  const codigo = String(kaos.codigo || '').trim();
  return { proyecto_id: kaos.id, ...(codigo ? { project_code: codigo } : {}) };
}

/**
 * La solicitud nueva de una OC aprobada. El NIT va tal cual: la Edge Function
 * lo normaliza (quita puntos y descarta el dígito de verificación).
 */
function nuevaSolicitud({ proyecto, oc, concepto, numeroOC, solicitadoPor }) {
  return {
    ...camposProyecto(proyecto),
    nombre:         String(oc.proveedorNombre || '').trim(),
    nit:            String(oc.proveedorNit    || '').trim(),
    concepto,
    total:          Number(oc.total),
    orden_compra:   numeroOC,
    solicitado_por: solicitadoPor || undefined,
  };
}

module.exports = { camposProyecto, nuevaSolicitud };
