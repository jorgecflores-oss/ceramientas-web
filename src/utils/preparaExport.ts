import { useHornoStore, anclaGuardada, UNIX_MINIMO } from '../store/hornoStore'
import type { Snapshot } from '../store/hornoStore'
import { getEventosCompletos } from '../services/hornoService'
import type { EventoFirmware, RespEventos } from '../services/hornoService'
import { completarCurvaEquipo, persistirSnapshot, TOPE_PAGINA_MS, TOPE_GLOBAL_MS } from './completarCurva'
import { esProcesoActivo } from '../types/horno'
import type { EstadoCompletar } from './completarCurva'

// Tope de la consulta de eventos (la curva tiene el suyo: por página y global, en completarCurva).
const TOPE_EVENTOS_MS = 5000
// Hueco entre puntos reales a partir del cual se avisa
const HUECO_MIN = 3

type MotivoFalla = Exclude<EstadoCompletar, 'ok' | 'sin_novedad'>

const MOTIVO_NO_COMPLETA: Record<MotivoFalla, string> = {
  sin_respuesta: `el controlador no respondio (tope de ${TOPE_PAGINA_MS / 1000} s por pagina y ${TOPE_GLOBAL_MS / 1000} s en total)`,
  vacio: 'el controlador no tiene curva en RAM (se reinicio o ya no guarda esta horneada)',
  otra_horneada: 'el controlador ya tiene otra horneada en su curva',
  no_verificable: 'no se pudo verificar que la curva del controlador sea la misma horneada (sin fecha de inicio valida y el primer punto no coincide)',
}

export interface ExtraExport {
  // Lineas AVISO ya armadas (completado, motivo, datos incompletos, huecos, minuto de horneada)
  avisos: string[]
  // true = los datos pueden terminar antes que la horneada: ningun tramo se declara "no alcanzada"
  datosIncompletos: boolean
  // true = no se pudo bajar la curva completa del controlador (para avisarlo en pantalla)
  sinCompletar: boolean
  // null = /eventos no disponible (firmware viejo, sin respuesta o horneada distinta)
  eventos: EventoFirmware[] | null
  eventosInfo: { horaValida: boolean; horaFuente: string; logOk: boolean } | null
  // Origen (ms) del reloj de horneada del equipo: t0/epoch de /curva. null = desconocido.
  ancla: number | null
  // Minutos que hay entre ese origen y el primer dato (DATOS cuenta desde el primer dato)
  offsetMin: number
}

// Ordena por tiempo, deja un punto por minuto repetido (el ultimo registrado) y descarta no finitos.
// La curva del firmware sella minutos enteros: varias muestras comparten t.
export function limpiarPuntos(pts: { t: number; temp: number }[]): { t: number; temp: number }[] {
  const ordenados = pts
    .filter(p => Number.isFinite(p.t) && Number.isFinite(p.temp))
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p.t - b.p.t) || (a.i - b.i))
    .map(x => x.p)
  const salida: { t: number; temp: number }[] = []
  for (const p of ordenados) {
    if (salida.length > 0 && salida[salida.length - 1].t === p.t) salida[salida.length - 1] = p
    else salida.push(p)
  }
  return salida
}

function conTimeout<T>(p: Promise<T>, ms: number, cancelar: { v: boolean }): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const tope = new Promise<'timeout'>(res => {
    timer = setTimeout(() => { cancelar.v = true; res('timeout') }, ms)
  })
  return Promise.race([p, tope]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

// Eventos: ordenados por seq (orden en que se registraron) y sin repetidos identicos.
function normalizarEventos(ev: EventoFirmware[]): EventoFirmware[] {
  const ordenados = [...ev].sort((a, b) => a.q - b.q)
  const vistos = new Set<string>()
  const salida: EventoFirmware[] = []
  for (const e of ordenados) {
    const clave = `${e.tp}|${e.m}|${e.e}|${e.t}|${e.et}|${e.x ?? ''}`
    if (vistos.has(clave)) continue
    vistos.add(clave)
    salida.push(e)
  }
  return salida
}

const dos = (n: number) => String(n).padStart(2, '0')

export function fmtHora(epochSeg: number): string {
  const d = new Date(epochSeg * 1000)
  return `${dos(d.getDate())}/${dos(d.getMonth() + 1)}/${d.getFullYear()} ${dos(d.getHours())}:${dos(d.getMinutes())}`
}

export async function prepararExportacion(hornoId: string, snapOriginal: Snapshot): Promise<{ snap: Snapshot; extra: ExtraExport }> {
  const avisos: string[] = []

  // 1. Completar la curva desde la RAM del controlador (tope 8 s por pagina, 40 s en total;
  // si se corta, se fusiona lo ya bajado)
  const cancelarC = { v: false }
  let comp: Awaited<ReturnType<typeof completarCurvaEquipo>>
  try {
    comp = await completarCurvaEquipo(hornoId, snapOriginal, { cancelar: cancelarC })
  } catch {
    comp = { estado: 'sin_respuesta', snap: snapOriginal, agregados: 0, parcial: false, ultimoMinuto: null, puntosBajados: 0, puntosEquipo: 0, fechaDesdeT0: false }
  }
  const completoOk = comp.estado === 'ok'
  // 'sin_novedad': lo guardado ya cubre todo lo que tiene el equipo, no es una falla
  const sinFalla = completoOk || comp.estado === 'sin_novedad'
  let snapCompletado = comp.snap ?? snapOriginal
  const sinCompletar = !sinFalla || comp.parcial
  // Bajada entera con el horno inactivo: queda confirmada como terminada
  const est = useHornoStore.getState().estados[hornoId]
  if (!sinCompletar && snapCompletado.terminada !== true && !esProcesoActivo(est?.estado ?? null) && !est?.corteLuz) {
    snapCompletado = { ...snapCompletado, terminada: true, finalPerdido: false, puntosEquipo: comp.puntosEquipo }
    persistirSnapshot(hornoId, snapCompletado)
    useHornoStore.setState(st => ({ curvaFinal: { ...st.curvaFinal, [hornoId]: null } }))
  }
  const snap: Snapshot = { ...snapCompletado, historialTemp: limpiarPuntos(snapCompletado.historialTemp) }
  const datos = snap.historialTemp
  const datosIncompletos = (sinFalla && comp.parcial) || (!sinFalla && snapCompletado.terminada !== true)

  // 2. Eventos de la horneada (tope propio). No se piden si el controlador no respondio (offline) ni si
  // ya tiene otra horneada: sus eventos serian de esa otra.
  let resp: RespEventos | null = null
  if (comp.estado !== 'sin_respuesta' && comp.estado !== 'otra_horneada') {
    const cancelarE = { v: false }
    try {
      const r = await conTimeout(getEventosCompletos(hornoId, cancelarE), TOPE_EVENTOS_MS, cancelarE)
      resp = r === 'timeout' ? null : r
    } catch {
      resp = null
    }
  }
  const eventos = resp ? normalizarEventos(resp.ev) : null

  // 3. Origen del reloj de horneada (para ubicar eventos y escribir "Minuto 0")
  const s = useHornoStore.getState()
  let ancla: number | null = null
  if (comp.estado !== 'otra_horneada') {
    const epochStore = s.curvaEpochMap[hornoId] ?? null
    const candidato = completoOk
      ? (s.tIniciosMap[hornoId] ?? null)
      : (epochStore !== null ? anclaGuardada(s.tIniciosMap[hornoId], hornoId, epochStore) : null)
    // Descarta un origen que no corresponde a estos datos (p. ej. de otra horneada posterior)
    if (candidato !== null && datos.length > 0 && candidato <= datos[0].t + 60000 && datos[0].t - candidato < 24 * 3600000) ancla = candidato
  }
  const offsetMin = ancla !== null && datos.length > 0 ? Math.max(0, (datos[0].t - ancla) / 60000) : 0

  // 4. Avisos
  if (!sinFalla) {
    avisos.push(`AVISO: no se pudo completar la curva desde el controlador (${MOTIVO_NO_COMPLETA[comp.estado as MotivoFalla]}). Se exportan los datos guardados en la app.`)
  }
  if (snapCompletado.fechaDesdeT0) {
    avisos.push('AVISO: fecha de inicio calculada con el reloj del equipo (el equipo no tenia hora al arrancar).')
  }
  if (completoOk && comp.agregados > 0) {
    avisos.push(`AVISO: ${comp.agregados} puntos completados desde el controlador.`)
  }
  if (sinFalla && comp.parcial) {
    avisos.push(`AVISO: curva completada hasta el minuto ${comp.ultimoMinuto} del reloj de horneada (${comp.puntosBajados} de ${comp.puntosEquipo} puntos del controlador): la consulta se corto por tiempo. Los datos pueden terminar antes que la horneada.`)
  }
  if (datosIncompletos && datos.length > 0) {
    const ult = datos[datos.length - 1]
    avisos.push(`AVISO: datos incompletos. Datos terminan en minuto ${((ult.t - snap.tInicio) / 60000).toFixed(1)}, ${Math.round(ult.temp)} grados. Horneada pudo seguir. No declarar etapa no alcanzada.`)
  }
  if (eventos === null) {
    avisos.push('AVISO: Eventos no disponibles.')
  } else if (resp && !resp.log_ok) {
    avisos.push('AVISO: el registro de eventos del controlador informa fallas (log_ok falso): puede estar incompleto.')
  }
  if (resp && (resp.perdidos ?? 0) > 0) {
    avisos.push(`AVISO: el controlador descarto ${resp.perdidos} eventos por saturacion de su cola.`)
  }

  // Huecos entre puntos reales
  let hayHueco = false
  for (let i = 1; i < datos.length; i++) {
    const durMin = (datos[i].t - datos[i - 1].t) / 60000
    if (durMin <= HUECO_MIN) continue
    hayHueco = true
    const desdeMin = (datos[i - 1].t - snap.tInicio) / 60000
    const hastaMin = (datos[i].t - snap.tInicio) / 60000
    let texto = `AVISO: hueco de ${Math.round(durMin)} min sin datos entre el minuto ${desdeMin.toFixed(1)} y el minuto ${hastaMin.toFixed(1)}.`
    if (eventos && ancla !== null) {
      // m es minuto del reloj de horneada del equipo; DATOS cuenta desde el primer dato
      const dentro = eventos.filter(e => e.m >= 0 && e.m >= desdeMin + offsetMin - 1 && e.m <= hastaMin + offsetMin + 1
        && (e.tp === 'corte_luz' || e.tp === 'reinicio' || e.tp === 'arranque_fresco' || e.tp === 'nvs_reparada'))
      if (dentro.length > 0) {
        texto += ` En ese tramo hay eventos: ${dentro.map(e => `${e.tp} (minuto de horneada ${e.m})`).join(', ')}.`
      }
    }
    avisos.push(texto)
  }
  if (hayHueco && eventos && ancla === null && eventos.some(e => e.tp === 'corte_luz' || e.tp === 'reinicio')) {
    avisos.push('AVISO: hay cortes o reinicios en EVENTOS; no se pudo ubicar en que hueco cayeron.')
  }

  // Minuto 0 en hora real: el reloj de horneada no cuenta el tiempo apagado
  const huboCorte = hayHueco || (eventos?.some(e => e.tp === 'corte_luz' || e.tp === 'reinicio') ?? false)
  if (huboCorte) {
    avisos.push('AVISO: Minuto de horneada no incluye tiempo apagado. Usar la hora de cada evento.')
  }

  return {
    snap,
    extra: {
      avisos,
      datosIncompletos,
      sinCompletar,
      eventos,
      eventosInfo: resp ? { horaValida: resp.hora_valida, horaFuente: resp.hora_fuente, logOk: resp.log_ok } : null,
      ancla,
      offsetMin,
    },
  }
}

function detalleEvento(e: EventoFirmware): string {
  switch (e.tp) {
    case 'reinicio': {
      const x = e.x ?? ''
      return `motivo ${x.replace(/\*$/, '') || 'desconocido'}${x.endsWith('*') ? '; habia horneada activa' : ''}`
    }
    case 'arranque_fresco':
      return `arranque nuevo de horneada; origen ${e.x ?? '?'}`
    case 'ejecutar_ignorado':
      return `comando ${e.x ?? 'ejecutar'} ignorado: ya habia una horneada en marcha`
    case 'nvs_reparada':
      return 'memoria NVS reparada (programas e historial del equipo se borraron)'
    case 'corte_luz': {
      const tipo = e.x === 'M' ? 'reanudacion con diferencia de temperatura chica'
        : e.x === 'R' ? 'reanudacion con diferencia de temperatura grande'
        : e.x === 'Z' ? 'reanudacion indicada por el maestro (multizona)'
        : 'reanudacion sin dato de comparacion'
      const dt = e.dt !== undefined ? `; dT ${e.dt > 0 ? '+' : ''}${e.dt} C` : ''
      const ap = e.ap !== undefined ? `; ${Math.round(e.ap / 60)} min desde el ultimo guardado del equipo (+-3 min)` : ''
      return tipo + dt + ap
    }
    default:
      return e.x ?? ''
  }
}

// Bloque EVENTOS (antes de DATOS). Hora de cada evento = su epoch, nunca minuto + minuto 0.
export function bloqueEventos(extra: ExtraExport): string {
  if (extra.eventos === null) return ''
  let txt = 'EVENTOS DE LA HORNEADA (hora, minuto, tipo, temperatura, etapa, detalle)\n'
  if (extra.eventosInfo) {
    txt += `Hora del equipo: ${extra.eventosInfo.horaValida ? `valida (${extra.eventosInfo.horaFuente})` : 'sin hora valida: los eventos sin hora figuran como "sin hora"'}\n`
  }
  if (extra.eventos.length === 0) {
    txt += '(sin eventos registrados)\n'
  }
  for (const e of extra.eventos) {
    const hora = e.e > 0 ? fmtHora(e.e) : 'sin hora'
    const min = e.m >= 0 ? String(e.m) : '-'
    const temp = e.t === null ? '-' : String(e.t)
    const etapa = e.et > 0 ? String(e.et) : '-'
    txt += `${hora}, ${min}, ${e.tp}, ${temp}, ${etapa}, ${detalleEvento(e)}\n`
  }
  return txt
}

// "Minuto 0 = dd/mm/aaaa hh:mm" con t0 o epoch de /curva. Aclara el desfase de DATOS si no arranca en 0.
export function lineaMinuto0(extra: ExtraExport): string {
  if (extra.ancla === null || extra.ancla <= UNIX_MINIMO * 1000) return ''
  let txt = `Minuto 0 = ${fmtHora(extra.ancla / 1000)} (inicio del reloj de horneada del equipo)\n`
  if (extra.offsetMin > 0.5) {
    txt += `DATOS cuenta los minutos desde el primer dato registrado, que cae en el minuto ${extra.offsetMin.toFixed(1)} del reloj de horneada (los minutos de EVENTOS son del reloj de horneada).\n`
  }
  return txt
}
