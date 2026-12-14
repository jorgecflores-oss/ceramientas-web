import { useHornoStore, anclaCurva, anclaGuardada, UNIX_MINIMO, UMBRAL_REBASE_MS } from '../store/hornoStore'
import type { Snapshot } from '../store/hornoStore'
import { paginarCurvaCompleta, getCurva, postHora } from '../services/hornoService'
import type { CurvaPaginada, CurvaFirmware } from '../services/hornoService'
import { STORAGE_KEYS } from './constants'
import { esProcesoActivo } from '../types/horno'
import { pasoActivo } from './programado'
import { calcularCurvaPrograma } from './curvaTeorica'
import { curvaCoincideConEntrada, maxTempReal } from './entradaSinFecha'
import type { EntradaHistorial } from './entradaSinFecha'

// Completa la curva guardada en la app con la RAM del controlador. Lo usan la exportación
// (preparaExport) y HornoPage al abrir con el horno inactivo (horneada que terminó con la app cerrada).

// Tope de cada página de /curva y de toda la bajada. Por MQTT una página tarda entre 0,3 y 3 s:
// con 8 páginas de 150 puntos la bajada completa ronda los 10-15 s.
export const TOPE_PAGINA_MS = 8000
export const TOPE_GLOBAL_MS = 40000

// Misma horneada sin epoch: el t0 del equipo y el guardado pueden diferir hasta esto.
// 5 min (igual que el umbral de rebasarCurva): el ancla que guarda la app sale de minutos enteros del
// equipo y puede diferir cerca de 1 min del t0 real del firmware; con 60 s una horneada legítima
// saldría como 'otra_horneada'. Dos horneadas del mismo horno no arrancan a menos de 5 min una de otra.
const TOLERANCIA_T0_MS = 5 * 60000
// Misma horneada sin epoch ni t0: el primer punto de ambos lados debe coincidir en temperatura
const TOLERANCIA_PRIMER_PUNTO = 3

export type EstadoCompletar = 'ok' | 'sin_novedad' | 'sin_respuesta' | 'vacio' | 'otra_horneada' | 'no_verificable'

export interface ResultadoCompletar {
  estado: EstadoCompletar
  // null solo si no había snapshot y no se pudo armar uno
  snap: Snapshot | null
  agregados: number
  // true = la bajada se cortó antes de cubrir el total del equipo (se fusionó lo bajado)
  parcial: boolean
  // Minuto (reloj de horneada del equipo) del último punto bajado y puntos bajados / total del equipo
  ultimoMinuto: number | null
  puntosBajados: number
  puntosEquipo: number
  // true = el equipo no tenía hora al arrancar (epoch inválido) y la fecha de inicio salió de t0
  fechaDesdeT0: boolean
}

type Verificacion = { ok: true } | { ok: false; estado: 'otra_horneada' | 'no_verificable' }

function leerMeta(hornoId: string): { epoch?: number; t0?: number } | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.CURVA_META(hornoId))
    return raw ? JSON.parse(raw) as { epoch?: number; t0?: number } : null
  } catch {
    return null
  }
}

// ¿La curva del equipo es de la misma horneada que la guardada?
// 1) Epoch válido de los dos lados: igual = misma, distinto = otra.
// 2) Sin epoch válido en alguno: t0 del equipo vs t0 guardado (tolerancia 5 min).
// 3) Sin t0 usable: temperatura del primer punto (±3 °C).
// Sin datos locales no hay nada que proteger: vale.
export function verificarMismaHorneada(
  hornoId: string,
  snap: Snapshot | null,
  eq: { epoch: number; t0?: number; primeraTemp: number | null },
): Verificacion {
  const s = useHornoStore.getState()
  const meta = leerMeta(hornoId)
  const primerLocal = snap?.historialTemp[0] ?? (s.historialTemps[hornoId] ?? [])[0] ?? null
  if (!primerLocal) return { ok: true }

  const epochLocal = s.curvaEpochMap[hornoId] ?? meta?.epoch ?? null
  if (eq.epoch > UNIX_MINIMO && epochLocal !== null && epochLocal > UNIX_MINIMO) {
    return epochLocal === eq.epoch ? { ok: true } : { ok: false, estado: 'otra_horneada' }
  }

  const t0Eq = eq.t0 !== undefined && eq.t0 > UNIX_MINIMO ? eq.t0 * 1000 : null
  const t0Local = s.tIniciosMap[hornoId] ?? (typeof meta?.t0 === 'number' ? meta.t0 : null)
  if (t0Eq !== null && t0Local !== null) {
    return Math.abs(t0Eq - t0Local) <= TOLERANCIA_T0_MS ? { ok: true } : { ok: false, estado: 'otra_horneada' }
  }

  if (eq.primeraTemp !== null && Math.abs(eq.primeraTemp - primerLocal.temp) <= TOLERANCIA_PRIMER_PUNTO) {
    return { ok: true }
  }
  return { ok: false, estado: 'no_verificable' }
}

// Deja el snapshot en memoria, en el store y en localStorage
export function persistirSnapshot(hornoId: string, snap: Snapshot) {
  try { localStorage.setItem(STORAGE_KEYS.SNAPSHOT(hornoId), JSON.stringify(snap)) } catch { /* sin storage: queda en memoria */ }
  useHornoStore.setState(s => ({
    snapshots: { ...s.snapshots, [hornoId]: snap },
    ...(s.hornoActivoId === hornoId ? { snapshot: snap } : {}),
  }))
}

interface OpcionesCompletar {
  cancelar?: { v: boolean }
  // Marca el snapshot resultante como terminada (HornoPage al abrir con el horno inactivo)
  terminada?: boolean
  // Primera página ya pedida (sonda de HornoPage)
  primeraPagina?: CurvaFirmware
}

export const t0Valido = (t: number | undefined): t is number => t !== undefined && t > UNIX_MINIMO

// El equipo no tiene hora: se le manda la del celular (el firmware la ignora si ya hay NTP) y se
// relee UNA vez la página 0 de /curva para leer su t0. Devuelve el t0 nuevo (seg) o undefined si
// falla, sigue inválido o la curva ya es de otra horneada (epoch distinto). Sin reintentos.
export async function sincronizarHoraEquipo(hornoId: string, epochCurva: number): Promise<number | undefined> {
  try {
    await postHora(hornoId, Math.floor(Date.now() / 1000))
    const nueva = await getCurva(hornoId, 0, TOPE_PAGINA_MS)
    if (nueva.epoch === epochCurva && t0Valido(nueva.t0)) return nueva.t0
  } catch (e) {
    console.warn('[CURVA_HORA] no se pudo sincronizar la hora del equipo', e)
  }
  return undefined
}

function resultado(estado: EstadoCompletar, snap: Snapshot | null, extra: Partial<ResultadoCompletar> = {}): ResultadoCompletar {
  return { estado, snap, agregados: 0, parcial: false, ultimoMinuto: null, puntosBajados: 0, puntosEquipo: 0, fechaDesdeT0: false, ...extra }
}

// Pide al controlador la curva completa y la fusiona con las mismas acciones del store que usa la
// app abierta (rebasarCurva + reemplazarCurvaCompleta: conserva lo previo al buffer del equipo, mantiene
// ancla y rebase). Solo si la curva del equipo es de la misma horneada (verificarMismaHorneada).
// Si la bajada se corta con páginas ya bajadas, las fusiona (parcial = true) en vez de descartarlas.
// Nunca pisa datos locales con una curva que no los extiende (más corta o igual, mismo factor f).
export async function completarCurvaEquipo(
  hornoId: string,
  snap: Snapshot | null,
  opciones: OpcionesCompletar = {},
): Promise<ResultadoCompletar> {
  let pag: CurvaPaginada
  try {
    pag = await paginarCurvaCompleta(hornoId, {
      cancelar: opciones.cancelar,
      topePaginaMs: TOPE_PAGINA_MS,
      topeGlobalMs: TOPE_GLOBAL_MS,
      primeraPagina: opciones.primeraPagina,
    })
  } catch {
    return resultado('sin_respuesta', snap)
  }
  if (pag.pts.length === 0) return resultado('vacio', snap, { puntosEquipo: pag.total })

  const info: Partial<ResultadoCompletar> = {
    parcial: pag.parcial,
    ultimoMinuto: pag.pts[pag.pts.length - 1].m,
    puntosBajados: pag.pts.length,
    puntosEquipo: pag.total,
  }
  // Sin hora en el equipo (epoch inválido y sin t0): se le manda la del celular (el firmware la ignora si
  // ya tiene NTP) y se relee UNA vez la primera página para leer t0. Los puntos ya bajados siguen
  // valiendo (m es relativo al inicio de la curva). Si falla o t0 sigue inválido, se sigue sin inventar fecha.
  let t0Equipo = pag.t0
  if (pag.epoch <= UNIX_MINIMO && !t0Valido(t0Equipo) && !opciones.cancelar?.v) {
    t0Equipo = (await sincronizarHoraEquipo(hornoId, pag.epoch)) ?? t0Equipo
  }
  const fechaDesdeT0 = pag.epoch <= UNIX_MINIMO && t0Valido(t0Equipo)
  info.fechaDesdeT0 = fechaDesdeT0

  const verif = verificarMismaHorneada(hornoId, snap, { epoch: pag.epoch, t0: t0Equipo, primeraTemp: pag.pts[0].t })
  if (!verif.ok) return resultado(verif.estado, snap, info)

  const store = useHornoStore.getState()
  const histAntes = store.historialTemps[hornoId] ?? []
  const respAncla = { epoch: pag.epoch, t0: t0Equipo }
  const anclaAntes = anclaGuardada(store.tIniciosMap[hornoId], hornoId, pag.epoch)
  const tUltimoM = pag.pts[pag.pts.length - 1].m

  // ¿Aporta algo? Si el último punto del equipo no pasa del último guardado y el factor f no
  // cambió, lo guardado ya cubre lo que sabe el equipo: no se toca nada.
  // Ancla: gana t0 (reloj del equipo) si la guardada difiere en más de 5 min; si no, se conserva la guardada
  const anclaT0 = anclaCurva(respAncla)
  const anclaEstimada = anclaT0 !== null
    ? (anclaAntes !== null && Math.abs(anclaT0 - anclaAntes) <= UMBRAL_REBASE_MS ? anclaAntes : anclaT0)
    : (anclaAntes ?? snap?.tInicio ?? (Date.now() - tUltimoM * 60000))
  const ultimoEquipoT = anclaEstimada + tUltimoM * 60000
  const ultimosLocales = [
    snap && snap.historialTemp.length > 0 ? snap.historialTemp[snap.historialTemp.length - 1].t : -Infinity,
    histAntes.length > 0 ? histAntes[histAntes.length - 1].t : -Infinity,
  ]
  const ultimoLocalT = Math.max(...ultimosLocales)
  const hayLocal = ultimoLocalT > -Infinity
  const fIgual = pag.f === (store.curvaFactorMap[hornoId] ?? 1)
  if (hayLocal && fIgual && ultimoEquipoT <= ultimoLocalT + 60000) {
    // Lo guardado ya cubre al equipo; si la fecha salió de t0, el snapshot lo recuerda para el informe
    if (fechaDesdeT0 && snap && !snap.fechaDesdeT0) {
      const marcada: Snapshot = { ...snap, fechaDesdeT0: true }
      persistirSnapshot(hornoId, marcada)
      return resultado('sin_novedad', marcada, info)
    }
    return resultado('sin_novedad', snap, info)
  }

  const rebasado = store.rebasarCurva(hornoId, respAncla, pag.pts[0].m)
  const anclaReal = anclaEstimada
  useHornoStore.getState().reemplazarCurvaCompleta(hornoId, pag.epoch, pag.desde, anclaReal, pag.pts, pag.f)

  const s2 = useHornoStore.getState()
  let hist = s2.historialTemps[hornoId] ?? []
  if (hist.length === 0) return resultado('vacio', snap, info)
  const anclaDespues = s2.tIniciosMap[hornoId] ?? anclaReal
  // Si el rebase movio el origen del reloj, la teorica del snapshot (anclada al origen viejo) se corre igual
  const delta = rebasado && anclaAntes !== null ? anclaDespues - anclaAntes : 0
  const puntosPrevios = snap?.historialTemp ?? histAntes
  const previos = puntosPrevios.map(p => ({ t: p.t + delta, temp: p.temp }))
  // Red de seguridad: si el store perdio el tramo inicial que lo guardado si tenia, se antepone
  if (previos.length > 0 && previos[0].t < hist[0].t - 60000) {
    hist = [...previos.filter(p => p.t < hist[0].t), ...hist]
  }
  const ultimoT = hist[hist.length - 1].t
  const tInicio = hist[0].t
  const base: Snapshot = snap ?? {
    modo: 'directa', programa: null, puntosTeoricos: [], historialTemp: [], tInicio, xAhoraFinal: 0,
  }
  const terminada = opciones.terminada ?? base.terminada
  const nuevo: Snapshot = {
    ...base,
    historialTemp: hist,
    puntosTeoricos: delta !== 0 ? base.puntosTeoricos.map(p => ({ ...p, t: p.t + delta })) : base.puntosTeoricos,
    tInicio,
    xAhoraFinal: (ultimoT - tInicio) / 60000,
    ...(terminada !== undefined ? { terminada } : {}),
    // tInicio = primer punto de la curva, que con m = 0 es exactamente t0 × 1000 cuando la fecha sale de t0
    ...(fechaDesdeT0 ? { fechaDesdeT0: true } : {}),
    // Total del equipo que ya se bajó completo: evita volver a bajar lo mismo en cada apertura
    ...(pag.parcial ? {} : { puntosEquipo: pag.total }),
  }
  // La pantalla muestra la curva completa (con programa y teorica intactos)
  persistirSnapshot(hornoId, nuevo)
  return resultado('ok', nuevo, { ...info, agregados: Math.max(0, hist.length - puntosPrevios.length) })
}

// Al abrir HornoPage con el horno inactivo: si lo guardado está incompleto (snapshot sin confirmar
// el final, o con menos puntos que el equipo, o sin nada), completa desde el controlador en segundo
// plano. Sin tope global de 5 s: 40 s en total y 8 s por página. `onEstado(true/false)` marca
// el período en que se está bajando (para el texto "Completando curva…").
export async function completarCurvaAlAbrir(hornoId: string, onEstado?: (bajando: boolean) => void): Promise<void> {
  const inicial = useHornoStore.getState()
  const snapAntes = inicial.snapshots[hornoId] ?? null
  const sinNada = snapAntes === null && (inicial.historialTemps[hornoId]?.length ?? 0) === 0
  let bajando = false
  let snapshotFinal = false
  let reconstruir = false
  try {
    // Sonda: una página para saber el total, el epoch y si es la misma horneada
    let sonda: CurvaFirmware
    try {
      sonda = await getCurva(hornoId, 0, TOPE_PAGINA_MS)
    } catch {
      return // sin respuesta: se queda con lo local
    }
    if (!Array.isArray(sonda.pts) || sonda.pts.length === 0) return
    const verif = verificarMismaHorneada(hornoId, snapAntes, { epoch: sonda.epoch, t0: sonda.t0, primeraTemp: sonda.pts[0].t })
    if (!verif.ok) {
      console.warn('[CURVA_COMPLETAR] no se completa:', verif.estado)
      return
    }
    const incompleto = snapAntes === null
      || snapAntes.terminada !== true
      || sonda.total > (snapAntes.puntosEquipo ?? snapAntes.historialTemp.length)
    if (!incompleto) {
      // Lo guardado ya estaba completo: igual puede faltar la teórica (snapshot 'directa' sin programa)
      reconstruir = true
      return
    }

    bajando = true
    onEstado?.(true)
    const res = await completarCurvaEquipo(hornoId, snapAntes, { terminada: true, primeraPagina: sonda })
    console.log('[CURVA_COMPLETAR]', res.estado, 'bajados', res.puntosBajados, 'de', res.puntosEquipo, res.parcial ? '(parcial)' : '')
    if (sinNada && res.snap) {
      // Sin snapshot previo: el clear nullea ancla/teórica residuales y arma un snapshot del historial;
      // después queda el completo.
      useHornoStore.getState().clearCurvaTeorica()
      persistirSnapshot(hornoId, res.snap)
      snapshotFinal = true
    } else if (res.estado === 'sin_novedad' && snapAntes && snapAntes.terminada !== true) {
      // Lo guardado ya cubre al equipo y el estado actual es inactivo: confirma el final
      persistirSnapshot(hornoId, { ...snapAntes, terminada: true, puntosEquipo: sonda.total })
    }
    reconstruir = res.estado === 'ok' || res.estado === 'sin_novedad'
  } finally {
    if (bajando) onEstado?.(false)
    // Sin snapshot previo y sin poder completar: igual limpia ancla/teórica residuales (como antes)
    if (sinNada && !snapshotFinal) useHornoStore.getState().clearCurvaTeorica()
    if (reconstruir) await reconstruirTeoricaPorNombre(hornoId)
  }
}

// Horneadas para las que ya se intentó reconstruir la teórica en esta sesión de la app (vale también si falló)
const intentosTeorica = new Set<string>()
// Tolerancia entre la temperatura máxima del programa por nombre y la máxima real de la curva
const TOLERANCIA_MAX_PROGRAMA = 30

// Snapshot terminado 'directa' sin programa (app abierta después del fin, o navegador que no vio la
// horneada): el gráfico mostraba solo la curva real. Se busca el programa por nombre en el historial
// del equipo (resolverProgramaDesdeHistorial) y, si su temperatura máxima es coherente con la real
// (±30 °C: en Conexión Directa el equipo nombra la entrada con el último programa elegido, que puede
// no haber corrido), se guarda el snapshot en modo 'programa' con las marcas del resultado, para que
// la exportación siga avisando "programa tomado por nombre". Una vez por horno y sesión; sin errores visibles.
async function reconstruirTeoricaPorNombre(hornoId: string): Promise<void> {
  try {
    const snap = useHornoStore.getState().snapshots[hornoId] ?? null
    if (!snap || snap.terminada !== true || snap.programa !== null || snap.historialTemp.length === 0) return
    if (intentosTeorica.has(hornoId)) return
    intentosTeorica.add(hornoId)
    // Import dinámico: exportarInforme importa preparaExport, que importa este módulo (evita el ciclo)
    const { resolverProgramaDesdeHistorial } = await import('./exportarInforme')
    const r = await resolverProgramaDesdeHistorial(hornoId, snap)
    if (!r || !r.programa) return
    const pasos = r.programa.pasos.filter(pasoActivo)
    if (pasos.length === 0) return
    const maxPrograma = Math.max(...pasos.map(p => p.temperatura))
    if (Math.abs(maxPrograma - maxTempReal(snap.historialTemp)) > TOLERANCIA_MAX_PROGRAMA) {
      console.warn('[TEORICA_NOMBRE] el programa por nombre no coincide con la temperatura real, no se reconstruye')
      return
    }
    // Mismo formato que un snapshot normal de modo programa: calcularCurvaPrograma (con tramo antepuesto
    // en arranque en caliente). Si la curva arranca a mitad del programa, queda la teórica alineada del resultado.
    const puntosTeoricos = r.pasoInicial === undefined
      ? calcularCurvaPrograma(r.programa.pasos, snap.historialTemp[0].temp, snap.tInicio)
      : r.puntosTeoricos
    // El snapshot pudo cambiar mientras se pedía el historial
    const actual = useHornoStore.getState().snapshots[hornoId] ?? null
    if (!actual || actual.programa !== null) return
    persistirSnapshot(hornoId, {
      ...actual,
      modo: 'programa',
      programa: r.programa,
      puntosTeoricos,
      programaDesdeHistorial: true,
      ...(r.programaOrigenSinFecha ? { programaOrigenSinFecha: true } : {}),
      ...(r.pasoInicial !== undefined ? { pasoInicial: r.pasoInicial, anclaT: r.anclaT, anclaTemp: r.anclaTemp } : {}),
    })
  } catch (e) {
    console.warn('[TEORICA_NOMBRE] no se pudo reconstruir', e)
  }
}

// Fecha de inicio (ms) de la entrada más reciente "Sin fecha" del historial, tomada del t0 del equipo
// (no depende de que este navegador haya visto la horneada). 'respaldo' = no se pudo consultar (equipo sin
// respuesta, proceso activo o corte de luz pendiente: /curva sería de otra horneada) → usar el snapshot.
// null = el equipo respondió pero no hay hora o la curva no coincide con la entrada. Solo se dibuja.
export async function estimarFechaInicioDesdeEquipo(
  hornoId: string,
  entrada: EntradaHistorial,
  cancelado: () => boolean,
): Promise<number | null | 'respaldo'> {
  const ocupado = () => {
    const est = useHornoStore.getState().estados[hornoId]
    return esProcesoActivo(est?.estado ?? null) || !!est?.corteLuz
  }
  if (ocupado()) return 'respaldo'
  try {
    const p0 = await getCurva(hornoId, 0, TOPE_PAGINA_MS)
    if (cancelado() || ocupado()) return 'respaldo'
    let t0 = p0.t0
    if (p0.epoch <= UNIX_MINIMO && !t0Valido(t0)) t0 = await sincronizarHoraEquipo(hornoId, p0.epoch)
    if (!t0Valido(t0) || !(p0.total > 0)) return null
    const ult = p0.total <= p0.pts.length ? p0 : await getCurva(hornoId, p0.total - 1, TOPE_PAGINA_MS)
    if (cancelado() || ocupado()) return 'respaldo'
    if (ult.epoch !== p0.epoch) return null // arrancó otra horneada mientras tanto
    const ultimo = ult.pts[ult.pts.length - 1]
    if (!ultimo || !curvaCoincideConEntrada(entrada, ultimo.m, ultimo.t)) return null
    return t0 * 1000
  } catch {
    return 'respaldo'
  }
}

// Al terminar una horneada con la app abierta: sigue paginando el poll incremental hasta cubrir el
// total del equipo (antes pedía una sola página de 150 puntos). Usa aplicarCurvaFirmware, igual que el poll.
export async function bajarCurvaHastaTotal(hornoId: string): Promise<void> {
  for (let i = 0; i < 15; i++) {
    const desde = useHornoStore.getState().curvaDesdeMap[hornoId] ?? 0
    const resp = await getCurva(hornoId, desde, TOPE_PAGINA_MS)
    useHornoStore.getState().aplicarCurvaFirmware(hornoId, resp)
    const nuevoDesde = useHornoStore.getState().curvaDesdeMap[hornoId] ?? 0
    // Sin avance (respuesta vieja descartada por el store) o ya cubierto el total
    if (resp.pts.length === 0 || nuevoDesde >= resp.total || nuevoDesde === desde) break
  }
}
