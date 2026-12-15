'use strict';
/**
 * repo/proyectosKaos.js — El espejo de los proyectos de KAOS.
 *
 * Regla de la capa: acá solo hay SQL. Qué hacer con las discrepancias se decide
 * en src/scripts/kaos-sync.js, no acá.
 */

const pg = require('../pg');

/**
 * Vuelca lo que entregó la API. Idempotente: correrlo dos veces deja lo mismo.
 *
 * `visto_en` se refresca SIEMPRE, incluso si nada más cambió. Es lo que permite
 * detectar bajas después de una reconciliación completa: lo que no se vio en
 * esta corrida, KAOS ya no lo entrega.
 *
 * Y `eliminado_en` se limpia: si KAOS lo vuelve a entregar, no está borrado. Un
 * proyecto restaurado allá recupera su estado acá en el siguiente aplicar.
 */
async function volcar(proyectos) {
  if (!proyectos.length) return 0;

  return pg.tx(async (c) => {
    let n = 0;
    for (const p of proyectos) {
      await c.query(
        `INSERT INTO erp.proyectos_kaos
           (kaos_id, project_code, nombre, descripcion, estado,
            ciudad, departamento, pais, zona, kaos_creado, kaos_actualizado, visto_en)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
         ON CONFLICT (kaos_id) DO UPDATE SET
           project_code     = EXCLUDED.project_code,
           nombre           = EXCLUDED.nombre,
           descripcion      = EXCLUDED.descripcion,
           estado           = EXCLUDED.estado,
           ciudad           = EXCLUDED.ciudad,
           departamento     = EXCLUDED.departamento,
           pais             = EXCLUDED.pais,
           zona             = EXCLUDED.zona,
           kaos_creado      = EXCLUDED.kaos_creado,
           kaos_actualizado = EXCLUDED.kaos_actualizado,
           visto_en         = now(),
           eliminado_en     = NULL`,
        [
          p.id, p.project_code, p.name || '', p.description ?? null, p.estado ?? null,
          p.ciudad ?? null, p.departamento ?? null, p.pais ?? null, p.zona ?? null,
          p.created_at ?? null, p.updated_at,
        ],
      );
      n++;
    }
    return n;
  });
}

async function marcaGuardada() {
  const r = await pg.one('SELECT ultima_marca FROM erp.kaos_sync_estado WHERE id = 1');
  return r ? r.ultima_marca : null;
}

async function guardarMarca(marca, resultado) {
  await pg.query(
    `UPDATE erp.kaos_sync_estado
        SET ultima_marca = COALESCE($1, ultima_marca),
            ultima_corrida = now(),
            ultimo_resultado = $2
      WHERE id = 1`, [marca, resultado || null]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Bajas: lo que una reconciliación completa ya no recibió
// ─────────────────────────────────────────────────────────────────────────────
// Acá solo se cuenta y se marca. Si conviene marcar —el freno contra una
// respuesta vacía o recortada de KAOS— lo decide src/kaosBajas.js.

/**
 * Los proyectos del espejo que la corrida que empezó en `inicio` no refrescó y
 * que todavía no estaban marcados como eliminados. Son las bajas nuevas.
 */
async function noVistosDesde(inicio) {
  return pg.rows(
    `SELECT kaos_id::text AS kaos_id, project_code, nombre
       FROM erp.proyectos_kaos
      WHERE visto_en < $1 AND eliminado_en IS NULL
      ORDER BY nombre`, [inicio]);
}

/** Cuántos proyectos del espejo siguen vivos (sin marca de eliminado). */
async function vivosEnEspejo() {
  const r = await pg.one(
    'SELECT count(*)::int AS n FROM erp.proyectos_kaos WHERE eliminado_en IS NULL');
  return r ? r.n : 0;
}

/** Marca como eliminados los que esa corrida no refrescó. Devuelve cuántos. */
async function marcarEliminados(inicio) {
  const r = await pg.query(
    `UPDATE erp.proyectos_kaos SET eliminado_en = now()
      WHERE visto_en < $1 AND eliminado_en IS NULL`, [inicio]);
  return r.rowCount;
}

/**
 * El informe de discrepancias. Cuatro preguntas, cada una con su consecuencia:
 *
 *  · ligados       ya se sabe qué fila del ERP es qué proyecto de KAOS
 *  · porNombre     el nombre coincide exacto: candidatos a ligar sin dudar
 *  · soloKaos      están en KAOS y no acá: el espejo los va a traer
 *  · soloErp       están acá y no en KAOS: centros de costo, huérfanos, u obras
 *                  viejas que nunca se cargaron. Cada uno se decide distinto,
 *                  por eso se devuelven con su `origen` y su conteo de uso.
 */
async function discrepancias() {
  const ligados = await pg.rows(
    `SELECT p.codigo, p.kaos_code, k.nombre AS kaos_nombre, k.zona
       FROM erp.proyectos p
       JOIN erp.proyectos_kaos k ON k.kaos_id = p.kaos_id
      ORDER BY p.codigo`);

  const porNombre = await pg.rows(
    `SELECT p.id, p.codigo, k.kaos_id, k.project_code, k.nombre AS kaos_nombre, k.zona
       FROM erp.proyectos p
       JOIN erp.proyectos_kaos k ON erp.norm(k.nombre) = erp.norm(p.codigo)
      WHERE p.kaos_id IS NULL
      ORDER BY p.codigo`);

  const soloKaos = await pg.rows(
    `SELECT k.kaos_id, k.project_code, k.nombre, k.estado, k.zona
       FROM erp.proyectos_kaos k
      WHERE NOT EXISTS (SELECT 1 FROM erp.proyectos p WHERE p.kaos_id = k.kaos_id)
        AND NOT EXISTS (SELECT 1 FROM erp.proyectos p WHERE erp.norm(p.codigo) = erp.norm(k.nombre))
      ORDER BY k.nombre`);

  // El uso decide qué hacer con los que solo están acá: uno con cientos de
  // compras es un centro de costo real, no un error de escritura.
  const soloErp = await pg.rows(
    `SELECT p.codigo, p.origen, p.activo, p.zona,
            (SELECT count(*) FROM erp.ordenes_compra   o WHERE o.proyecto_id = p.id)
          + (SELECT count(*) FROM erp.ordenes_servicio s WHERE s.proyecto_id = p.id)
          + (SELECT count(*) FROM erp.requerimientos   r WHERE r.proyecto_id = p.id)
          + (SELECT count(*) FROM erp.historial_precios h WHERE h.proyecto_id = p.id) AS documentos
       FROM erp.proyectos p
      WHERE p.kaos_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM erp.proyectos_kaos k
                         WHERE erp.norm(k.nombre) = erp.norm(p.codigo))
      ORDER BY documentos DESC, p.codigo`);

  const sinZona = await pg.one(
    `SELECT count(*) FILTER (WHERE zona IS NULL) AS sin,
            count(*) AS total FROM erp.proyectos_kaos`);

  return { ligados, porNombre, soloKaos, soloErp, sinZona };
}

// ─────────────────────────────────────────────────────────────────────────────
// El espejo alimenta el catálogo
// ─────────────────────────────────────────────────────────────────────────────
// Tres reglas, y las tres importan:
//
//  1. `codigo` NUNCA se toca en una fila que ya existía. Es lo que imprimen los
//     PDF y lo que `erp.vw_gastos` muestra por JOIN — o sea que pisarlo
//     reescribiría cómo se ve todo el pasado de esa obra en el control de
//     costos. Los proyectos viejos conservan su código de siempre.
//
//  2. La zona se valida contra `erp.zonas`. `erp.zona_canonica()` no valida
//     —devuelve tal cual lo que le den— así que una zona que KAOS tuviera y el
//     ERP no rompería la llave foránea. Lo que no calce queda en NULL.
//
//  3. `activo` sale del `estado` de KAOS. Es el dueño del catálogo: si allá la
//     obra se cerró, acá deja de ofrecerse para documentos nuevos. Y si allá la
//     BORRARON (`eliminado_en`), también: la fila queda inactiva, como historial,
//     y sus documentos siguen apuntándole. No se borra ni se manda a la bandeja,
//     porque eso les quitaría el proyecto a documentos que sí lo tenían.

const CAMPOS_DESDE_KAOS = `
  nombre       = k.nombre,
  ciudad       = k.ciudad,
  departamento = k.departamento,
  zona         = (SELECT z.zona FROM erp.zonas z
                   WHERE erp.norm(z.zona) = erp.norm(k.zona)),
  activo       = (k.estado = 'Activo' AND k.eliminado_en IS NULL),
  updated_at   = now()`;

/**
 * Vuelca el espejo sobre el catálogo.
 *
 * @param {boolean} opts.aplicar  false (por defecto) solo cuenta qué haría.
 */
async function aplicar({ aplicar: hacerlo = false } = {}) {
  return pg.tx(async (c) => {
    // Los que este aplicar va a desactivar porque KAOS los borró. Se miden ANTES
    // del UPDATE: después ya están inactivos y no se distinguen de los demás.
    const desactivados = await c.query(
      `SELECT p.codigo, k.project_code
         FROM erp.proyectos p
         JOIN erp.proyectos_kaos k ON k.kaos_id = p.kaos_id
        WHERE p.origen = 'kaos' AND p.activo AND k.eliminado_en IS NOT NULL
        ORDER BY p.codigo`);

    // Los ya ligados: se actualizan. `codigo` queda intacto.
    const upd = await c.query(
      `UPDATE erp.proyectos p SET ${CAMPOS_DESDE_KAOS}
         FROM erp.proyectos_kaos k
        WHERE p.kaos_id = k.kaos_id AND p.origen = 'kaos'
       RETURNING p.codigo`);

    // Los de KAOS que todavía no están: entran como proyectos nuevos.
    //
    // `codigo` toma el NOMBRE de KAOS y no su project_code. El código corto
    // (KP-XXXXXX) es una llave, no una etiqueta: ponerlo en `codigo` haría que
    // el desplegable del comprador y el PDF que recibe el proveedor dijeran
    // "KP-4T7Q2X" en vez del nombre de la obra. El KP queda en `kaos_code`,
    // que es donde sirve.
    // DISTINCT ON no es un adorno. El filtro de abajo compara contra lo que ya
    // hay en erp.proyectos, pero no entre las filas que esta misma sentencia
    // inserta: dos proyectos de KAOS con el mismo nombre pasaban los dos y
    // chocaban con el índice único sobre erp.norm(codigo).
    //
    // Y el fallo no era parcial: la sentencia corre dentro de la transacción del
    // volcado, así que un solo duplicado en KAOS abortaba TODA la aplicación y
    // no entraba ni un proyecto. Comprobado antes de arreglarlo.
    //
    // Se queda el modificado más recientemente; el otro se informa como choque
    // para que alguien lo resuelva en KAOS, que es donde se decide cuál vale.
    const ins = await c.query(
      `INSERT INTO erp.proyectos
         (codigo, nombre, ciudad, departamento, zona, activo, origen, kaos_id, kaos_code)
       SELECT DISTINCT ON (erp.norm(k.nombre))
              k.nombre, k.nombre, k.ciudad, k.departamento,
              (SELECT z.zona FROM erp.zonas z WHERE erp.norm(z.zona) = erp.norm(k.zona)),
              (k.estado = 'Activo'), 'kaos', k.kaos_id, k.project_code
         FROM erp.proyectos_kaos k
        WHERE k.eliminado_en IS NULL
          AND NOT EXISTS (SELECT 1 FROM erp.proyectos p WHERE p.kaos_id = k.kaos_id)
          AND NOT EXISTS (SELECT 1 FROM erp.proyectos p
                           WHERE erp.norm(p.codigo) = erp.norm(k.nombre))
        ORDER BY erp.norm(k.nombre), k.kaos_actualizado DESC, k.project_code
       RETURNING codigo, kaos_code`);

    // Los que chocan: el nombre de KAOS ya existe en el catálogo, en una fila
    // que no está ligada —típicamente una obra vieja e inactiva—. No se inserta
    // (el índice único lo rechazaría) ni se liga por la fuerza: que dos filas
    // compartan nombre es justo lo que una persona tiene que resolver.
    const choques = await c.query(
      `SELECT k.project_code, k.nombre, p.codigo AS fila_erp, p.activo
         FROM erp.proyectos_kaos k
         JOIN erp.proyectos p ON erp.norm(p.codigo) = erp.norm(k.nombre)
        WHERE p.kaos_id IS NULL AND k.eliminado_en IS NULL
        ORDER BY k.nombre`);

    // Duplicados dentro del propio KAOS: dos proyectos con el mismo nombre. Solo
    // entra uno, así que el otro hay que verlo.
    const duplicadosKaos = await c.query(
      `SELECT erp.norm(nombre) AS nombre, string_agg(project_code, ' + ' ORDER BY project_code) AS codigos
         FROM erp.proyectos_kaos WHERE eliminado_en IS NULL
        GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`);

    const resumen = {
      actualizados: upd.rowCount, insertados: ins.rows, desactivados: desactivados.rows,
      choques: choques.rows, duplicadosKaos: duplicadosKaos.rows,
    };
    if (!hacerlo) throw new SimulacionTerminada(resumen);
    return resumen;
  });
}

/** Aborta la transacción del ensayo llevándose el resultado. */
class SimulacionTerminada extends Error {
  constructor(resumen) { super('simulacion'); this.resumen = resumen; }
}

// ── Para tesorería ──────────────────────────────────────────────────────────
// Cash_Flow ya no tiene catálogo propio: su proyecto_id es el UUID de KAOS. El
// desplegable de "Enviar a tesorería" sale de este espejo, sin salir a la red:
// si KAOS no responde, el envío sigue funcionando con la última sincronización.

// Solo los ACTIVOS en KAOS se pueden usar para una solicitud nueva. Uno inactivo
// es historial: se consulta en tesorería, pero para cargarle un pago nuevo hay
// que reactivarlo en KAOS. Es la misma regla que aplica Cash_Flow. Uno BORRADO
// en KAOS (`eliminado_en`) conserva su último estado en el espejo, así que se
// excluye aparte: si no, se seguiría ofreciendo como activo.
const ESTADO_ACTIVO = 'Activo';

/** Los proyectos ACTIVOS de KAOS, ordenados por nombre. `id` es el kaos_id. */
async function paraTesoreria() {
  return pg.rows(
    `SELECT kaos_id::text AS id, nombre AS name, project_code AS codigo, estado
       FROM erp.proyectos_kaos
      WHERE estado = $1 AND eliminado_en IS NULL
      ORDER BY nombre`, [ESTADO_ACTIVO]);
}

/**
 * El proyecto { id, codigo } si el kaos_id existe en el espejo y está activo en
 * KAOS; null si no. `codigo` es el project_code (KP-XXXXXX, T-151).
 */
async function activoParaTesoreria(kaosId) {
  return pg.one(
    `SELECT kaos_id::text AS id, project_code AS codigo FROM erp.proyectos_kaos
      WHERE kaos_id::text = $1 AND estado = $2 AND eliminado_en IS NULL`,
    [String(kaosId || ''), ESTADO_ACTIVO]);
}

/**
 * El proyecto de KAOS al que está atado un proyecto del ERP, buscado por su
 * código. null si no está atado (origen local) o si el espejo no lo tiene.
 */
async function deProyectoErp(codigo) {
  const limpio = String(codigo || '').trim();
  if (!limpio) return null;
  return pg.one(
    `SELECT k.kaos_id::text AS id, k.nombre AS name, k.estado, k.project_code AS codigo
       FROM erp.proyectos p
       JOIN erp.proyectos_kaos k ON k.kaos_id = p.kaos_id
      WHERE erp.norm(p.codigo) = erp.norm($1)`, [limpio]);
}

module.exports = {
  volcar, marcaGuardada, guardarMarca, discrepancias, aplicar, SimulacionTerminada,
  noVistosDesde, vivosEnEspejo, marcarEliminados,
  paraTesoreria, activoParaTesoreria, deProyectoErp,
};
