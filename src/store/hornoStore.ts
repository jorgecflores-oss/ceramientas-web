import { create } from 'zustand'
import type { EstadoMQTT, Horno, Programa, PuntoCurva } from '../types/horno'
import { STORAGE_KEYS } from '../utils/constants'
import { calcularCurvaPrograma } from '../utils/curvaTeorica'

const CAPACIDAD_PROGRAMAS = 44

function parsoPasoValido(p: unknown): boolean {
  return (
    p !== null && typeof p === 'object' &&
    typeof (p as Record<string, unknown>).velocidad === 'number' &&
    typeof (p as Record<string, unknown>).temperatura === 'number' &&
    typeof (p as Record<string, unknown>).tiempo === 'number'
  )
}

function parseProgramasCacheValido(raw: string | null): Programa[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length !== CAPACIDAD_PROGRAMAS) return null
    if (!parsed.every(p => p && Array.isArray(p.pasos) && p.pasos.every(parsoPasoValido))) return null
    return parsed as Programa[]
  } catch {
    return null
  }
}

function parseSnapshotValido(raw: string | null): Snapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (!Array.isArray(parsed.puntosTeoricos) || !Array.isArray(parsed.historialTemp)) return null
    if (typeof parsed.tInicio !== 'number') return null
    return parsed as Snapshot
  } catch {
    return null
  }
}

interface AnclaStorage {
  timestampInicio: number
  tempInicio: number
  programa: Programa
}

export interface Snapshot {
  modo: 'programa' | 'directa'
  programa: Programa | null
  puntosTeoricos: PuntoCurva[]
  historialTemp: { t: number; temp: number }[]
  tInicio: number
  xAhoraFinal: number
  // true = la horneada terminó Y la curva se bajó completa del controlador (o lo guardado ya la cubría).
  // Ausente/false = pueden faltar datos finales: se reintenta la bajada y la exportación avisa.
  terminada?: boolean
  // true = el controlador ya no tiene la curva de esta horneada: no hay nada que reintentar
  finalPerdido?: boolean
  // Identidad de la horneada: epoch de /curva y, con firmware que lo mande, su id
  epoch?: number
  idHorneada?: number | string
  // Total de puntos que tenía la curva del controlador cuando se completó desde él (bajada completa).
  // Evita volver a bajar la misma curva en cada apertura cuando lo guardado quedó con menos puntos (downsample).
  puntosEquipo?: number
  // true = el equipo no tenía hora al arrancar la horneada: la fecha de inicio salió de t0 (reloj del equipo)
  fechaDesdeT0?: boolean
  // Programa y teórica reconstruidos por nombre desde /historial (no del arranque real); ver resolverProgramaDesdeHistorial.
  // pasoInicial/anclaT/anclaTemp: la curva del equipo arranca a mitad del programa.
  programaDesdeHistorial?: boolean
  programaOrigenSinFecha?: boolean
  pasoInicial?: number
  anclaT?: number
  anclaTemp?: number
}

interface HornoState {
  // Multi-horno colecciones
  hornos: Horno[]
  hornoActivoId: string | null
  passwords: Record<string, string>
  estados: Record<string, EstadoMQTT | null>
  historialTemps: Record<string, { t: number; temp: number }[]>
  programasCache: Record<string, Programa[]>
  programasActivos: Record<string, Programa | null>
  puntosTeoricosMap: Record<string, PuntoCurva[]>
  tIniciosMap: Record<string, number | null>
  curvaEpochMap: Record<string, number | null>
  curvaDesdeMap: Record<string, number>
  curvaFactorMap: Record<string, number>
  tempIniciosMap: Record<string, number | null>
  mqttConectado: boolean
  // Bajada de los datos finales de la curva, por hornoId. NO se persiste.
  curvaFinal: Record<string, 'bajando' | 'falta' | null>
  continuarEpoch: Record<string, boolean>
  ultimoVia: Record<string, 'http' | 'mqtt' | null>
  ultimoRespuestaAt: Record<string, number>
  // LWT por hornoId (topic /online), NO se persiste. Sin clave = desconocido (firmware viejo)
  onlineMQTT: Record<string, { estado: 'online' | 'offline'; desde: number }>

  // Vista single-horno derivada (backward compat)
  hornoActivo: Horno | null
  password: string | null
  estado: EstadoMQTT | null
  historialTemp: { t: number; temp: number }[]
  programas: Programa[]
  programaActivo: Programa | null
  puntosTeoricos: PuntoCurva[]
  tInicio: number | null
  tempInicio: number | null
  ultimosYMax: Record<string, number>
  ultimoYMax: number | null
  snapshots: Record<string, Snapshot | null>
  snapshot: Snapshot | null

  // Acciones multi-horno
  agregarHorno: (h: Horno, pass: string) => void
  quitarHorno: (id: string) => void
  setHornoActivo: (id: string) => void

  // Acciones single-horno (backward compat, firmas idénticas)
  setHorno: (h: Horno, pass: string) => void
  clearHorno: () => void
  setEstado: (e: EstadoMQTT) => void
  setMqttConectado: (c: boolean) => void
  registrarRespuesta: (hornoId: string, via: 'http' | 'mqtt') => void
  setOnlineMQTT: (hornoId: string, estado: 'online' | 'offline') => void
  pushTemp: (temp: number) => void
  reemplazarCurvaCompleta: (hornoId: string, epoch: number, desde: number, tAncla: number, puntos: { m: number; t: number }[], f?: number) => void
  aplicarCurvaFirmware: (hornoId: string, resp: { epoch: number; t0?: number; total: number; f?: number; desde: number; pts: { m: number; t: number }[] }) => void
  rebasarCurva: (hornoId: string, resp: { epoch: number; t0?: number }, primerM?: number) => boolean
  flushHistorial: () => void
  resetHistorial: () => void
  setProgramas: (p: Programa[]) => void
  setCurvaTeorica: (programa: Programa, puntos: PuntoCurva[], tInicio: number, tempInicio: number) => void
  clearCurvaTeorica: () => void
  setUltimoYMax: (id: string, ymax: number) => void
  guardarSnapshot: () => void
  limpiarSnapshot: (id: string) => void
  marcarContinuar: (hornoId: string) => void
  loadCurvaFromStorage: () => void
  loadFromStorage: () => void
}

const MAX_HISTORIAL = 500

// Umbral 1700000000 (~nov 2023): descarta epoch/t0 sin NTP (0) o derivados de millis().
export const UNIX_MINIMO = 1700000000
// Diferencia de ancla a partir de la cual se considera que el equipo re-basó su reloj.
export const UMBRAL_REBASE_MS = 5 * 60000

// Ancla con la que están ubicados los puntos del historial: tIniciosMap, o
// CURVA_META.t0 de la misma horneada si clearCurvaTeorica ya lo nulleó.
export function anclaGuardada(tInicio: number | null | undefined, hornoId: string, epoch: number): number | null {
  if (tInicio != null) return tInicio
  try {
    const metaRaw = localStorage.getItem(STORAGE_KEYS.CURVA_META(hornoId))
    const meta = metaRaw ? JSON.parse(metaRaw) as { epoch: number; t0?: number } : null
    if (meta && meta.epoch === epoch && typeof meta.t0 === 'number') return meta.t0
  } catch { /* meta ilegible: sin ancla previa */ }
  return null
}

// Ancla del eje de la curva (ms). Preferir t0 (origen del reloj del proceso: tras
// reanudar, bufferCurva.m cuenta desde ahí) sobre epoch (fecha original de arranque).
// Firmware viejo no manda t0 → epoch. Sin ninguno válido → null (fallback del llamador).
export function anclaCurva(resp: { epoch: number; t0?: number }): number | null {
  if (resp.t0 !== undefined && resp.t0 > UNIX_MINIMO) return resp.t0 * 1000
  return resp.epoch > UNIX_MINIMO ? resp.epoch * 1000 : null
}

function downsamplePorBuckets(
  puntos: { t: number; temp: number }[],
  t0: number,
  now: number,
  cantidadBuckets: number
): { t: number; temp: number }[] {
  const desdeInicio = puntos.filter(p => p.t >= t0)
  if (desdeInicio.length === 0) return []
  const span = Math.max(now - t0, 1)
  const anchoBucket = span / cantidadBuckets
  const buckets = new Map<number, { t: number; temp: number }>()
  // Cuántos puntos crudos con el mismo `t` (minuto entero del firmware) cayeron en el bucket
  const mismoT = new Map<number, number>()
  for (const p of desdeInicio) {
    const idx = Math.floor((p.t - t0) / anchoBucket)
    const previo = buckets.get(idx)
    mismoT.set(idx, previo && previo.t === p.t ? (mismoT.get(idx) ?? 1) + 1 : 1)
    buckets.set(idx, p)
  }
  // El último punto de un minuto se muestreó al final de ese minuto, no al principio:
  // sin este corrimiento la curva real queda adelantada ~1 min respecto de la teórica.
  // Solo se corre al colapsar (n>1): un punto ya corrido tiene n=1 y no se vuelve a mover.
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([idx, p]) => {
    const n = mismoT.get(idx) ?? 1
    return n > 1 ? { t: p.t + Math.round((n - 1) / n * 60000), temp: p.temp } : p
  })
}

const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {}

function removeKey<T>(record: Record<string, T>, id: string): Record<string, T> {
  const copy = { ...record }
  delete copy[id]
  return copy
}

function persistirLista(hornos: Horno[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.HORNOS_LISTA, JSON.stringify(hornos))
  } catch (e) {
    console.error('[persistirLista]', e)
  }
}

interface MapsPartial {
  hornos: Horno[]
  hornoActivoId: string | null
  passwords: Record<string, string>
  estados: Record<string, EstadoMQTT | null>
  historialTemps: Record<string, { t: number; temp: number }[]>
  programasCache: Record<string, Programa[]>
  programasActivos: Record<string, Programa | null>
  puntosTeoricosMap: Record<string, PuntoCurva[]>
  tIniciosMap: Record<string, number | null>
  tempIniciosMap: Record<string, number | null>
  ultimosYMax: Record<string, number>
  snapshots: Record<string, Snapshot | null>
}

function derivar(s: MapsPartial) {
  const id = s.hornoActivoId
  const hornoActivo = id ? (s.hornos.find(h => h.hornoId === id) ?? null) : null
  return {
    hornoActivo,
    password: id ? (s.passwords[id] ?? null) : null,
    estado: id ? (s.estados[id] ?? null) : null,
    historialTemp: id ? (s.historialTemps[id] ?? []) : [],
    programas: id ? (s.programasCache[id] ?? []) : [],
    programaActivo: id ? (s.programasActivos[id] ?? null) : null,
    puntosTeoricos: id ? (s.puntosTeoricosMap[id] ?? []) : [],
    tInicio: id ? (s.tIniciosMap[id] ?? null) : null,
    tempInicio: id ? (s.tempIniciosMap[id] ?? null) : null,
    ultimoYMax: id ? (s.ultimosYMax[id] ?? null) : null,
    snapshot: id ? (s.snapshots[id] ?? null) : null,
  }
}

export const useHornoStore = create<HornoState>((set, get) => ({
  // Multi-horno colecciones
  hornos: [],
  hornoActivoId: null,
  passwords: {},
  estados: {},
  historialTemps: {},
  programasCache: {},
  programasActivos: {},
  puntosTeoricosMap: {},
  tIniciosMap: {},
  curvaEpochMap: {},
  curvaDesdeMap: {},
  curvaFactorMap: {},
  tempIniciosMap: {},
  mqttConectado: false,
  curvaFinal: {},
  continuarEpoch: {},
  ultimoVia: {},
  ultimoRespuestaAt: {},
  onlineMQTT: {},

  // Vista derivada — se calculará al cargar desde storage; inicial vacía
  hornoActivo: null,
  password: null,
  estado: null,
  historialTemp: [],
  programas: [],
  programaActivo: null,
  puntosTeoricos: [],
  tInicio: null,
  tempInicio: null,
  ultimosYMax: {},
  ultimoYMax: null,
  snapshots: {},
  snapshot: null,

  // --- Multi-horno ---

  agregarHorno: (h, pass) => {
    const s = get()
    const yaExiste = s.hornos.some(x => x.hornoId === h.hornoId)
    const hornos = yaExiste
      ? s.hornos.map(x => (x.hornoId === h.hornoId ? h : x))
      : [...s.hornos, h]
    const passwords = { ...s.passwords, [h.hornoId]: pass }

    if (h.ip) localStorage.setItem(STORAGE_KEYS.IP_CACHE(h.hornoId), h.ip)
    if (h.potencia) localStorage.setItem(STORAGE_KEYS.POTENCIA(h.hornoId), String(h.potencia))
    localStorage.setItem(STORAGE_KEYS.PASS(h.hornoId), pass)
    persistirLista(hornos)

    const hornoActivoId = s.hornoActivoId ?? h.hornoId
    const maps: MapsPartial = { ...s, hornos, passwords, hornoActivoId }
    set({ hornos, passwords, hornoActivoId, ...derivar(maps) })
  },

  quitarHorno: (id) => {
    const s = get()
    const hornos = s.hornos.filter(h => h.hornoId !== id)
    const passwords = removeKey(s.passwords, id)
    const estados = removeKey(s.estados, id)
    const historialTemps = removeKey(s.historialTemps, id)
    const programasCache = removeKey(s.programasCache, id)
    const programasActivos = removeKey(s.programasActivos, id)
    const puntosTeoricosMap = removeKey(s.puntosTeoricosMap, id)
    const tIniciosMap = removeKey(s.tIniciosMap, id)
    const tempIniciosMap = removeKey(s.tempIniciosMap, id)

    localStorage.removeItem(STORAGE_KEYS.PASS(id))
    localStorage.removeItem(STORAGE_KEYS.IP_CACHE(id))
    localStorage.removeItem(STORAGE_KEYS.POTENCIA(id))
    localStorage.removeItem(STORAGE_KEYS.INICIO(id))
    localStorage.removeItem(STORAGE_KEYS.PROGRAMAS_CACHE(id))
    localStorage.removeItem(STORAGE_KEYS.CURVA(id))
    persistirLista(hornos)

    const hornoActivoId = s.hornoActivoId === id
      ? (hornos[0]?.hornoId ?? null)
      : s.hornoActivoId

    const ultimosYMax = removeKey(s.ultimosYMax, id)
    const snapshots = removeKey(s.snapshots, id)
    localStorage.removeItem(STORAGE_KEYS.SNAPSHOT(id))
    const maps: MapsPartial = {
      hornos, hornoActivoId, passwords, estados, historialTemps,
      programasCache, programasActivos, puntosTeoricosMap, tIniciosMap, tempIniciosMap,
      ultimosYMax, snapshots,
    }
    set({ ...maps, ...derivar(maps) })
  },

  setHornoActivo: (id) => {
    const s = get()
    const maps: MapsPartial = { ...s, hornoActivoId: id }
    set({ hornoActivoId: id, ...derivar(maps) })
  },

  // --- Single-horno backward compat ---

  setHorno: (h, pass) => {
    const s = get()
    const yaExiste = s.hornos.some(x => x.hornoId === h.hornoId)
    const hornos = yaExiste
      ? s.hornos.map(x => (x.hornoId === h.hornoId ? h : x))
      : [...s.hornos, h]
    const passwords = { ...s.passwords, [h.hornoId]: pass }

    localStorage.setItem(STORAGE_KEYS.PASS(h.hornoId), pass)
    localStorage.setItem(STORAGE_KEYS.HORNO_ID, h.hornoId)
    if (h.ip) localStorage.setItem(STORAGE_KEYS.IP_CACHE(h.hornoId), h.ip)
    if (h.potencia) localStorage.setItem(STORAGE_KEYS.POTENCIA(h.hornoId), String(h.potencia))
    persistirLista(hornos)

    const hornoActivoId = h.hornoId
    const maps: MapsPartial = { ...s, hornos, passwords, hornoActivoId }
    set({ hornos, passwords, hornoActivoId, ...derivar(maps) })
  },

  clearHorno: () => {
    const id = get().hornoActivoId
    if (id) {
      localStorage.removeItem(STORAGE_KEYS.PASS(id))
      localStorage.removeItem(STORAGE_KEYS.INICIO(id))
      localStorage.removeItem(STORAGE_KEYS.PROGRAMAS_CACHE(id))
      localStorage.removeItem(STORAGE_KEYS.CURVA(id))
    }
    localStorage.removeItem(STORAGE_KEYS.HORNO_ID)

    const s = get()
    const hornos = id ? s.hornos.filter(h => h.hornoId !== id) : s.hornos
    persistirLista(hornos)

    const passwords = id ? removeKey(s.passwords, id) : s.passwords
    const estados = id ? removeKey(s.estados, id) : s.estados
    const historialTemps = id ? removeKey(s.historialTemps, id) : s.historialTemps
    const programasCache = id ? removeKey(s.programasCache, id) : s.programasCache
    const programasActivos = id ? removeKey(s.programasActivos, id) : s.programasActivos
    const puntosTeoricosMap = id ? removeKey(s.puntosTeoricosMap, id) : s.puntosTeoricosMap
    const tIniciosMap = id ? removeKey(s.tIniciosMap, id) : s.tIniciosMap
    const tempIniciosMap = id ? removeKey(s.tempIniciosMap, id) : s.tempIniciosMap
    const ultimosYMax = id ? removeKey(s.ultimosYMax, id) : s.ultimosYMax
    const snapshots = id ? removeKey(s.snapshots, id) : s.snapshots
    if (id) localStorage.removeItem(STORAGE_KEYS.SNAPSHOT(id))

    const hornoActivoId = hornos[0]?.hornoId ?? null
    const maps: MapsPartial = {
      hornos, hornoActivoId, passwords, estados, historialTemps,
      programasCache, programasActivos, puntosTeoricosMap, tIniciosMap, tempIniciosMap,
      ultimosYMax, snapshots,
    }
    set({ ...maps, ...derivar(maps) })
  },

  setEstado: (e) => {
    const id = get().hornoActivoId
    if (!id) return
    const estados = { ...get().estados, [id]: e }
    set({ estados, estado: e })
  },

  setMqttConectado: (c) => set({ mqttConectado: c }),

  registrarRespuesta: (hornoId, via) => set(state => {
    const VENTANA_MQTT_PROTEGIDA = 60_000
    // HTTP no debe pisar verde MQTT reciente (ni el timestamp que usa el fallback de HornoPage)
    if (
      via === 'http' &&
      state.ultimoVia[hornoId] === 'mqtt' &&
      Date.now() - (state.ultimoRespuestaAt[hornoId] ?? 0) < VENTANA_MQTT_PROTEGIDA
    ) return state
    return {
      ultimoVia: { ...state.ultimoVia, [hornoId]: via },
      ultimoRespuestaAt: { ...state.ultimoRespuestaAt, [hornoId]: Date.now() },
    }
  }),

  // Si el estado no cambió no se toca 'desde' (marca el inicio del estado actual)
  setOnlineMQTT: (hornoId, estado) => set(state =>
    state.onlineMQTT[hornoId]?.estado === estado
      ? state
      : { onlineMQTT: { ...state.onlineMQTT, [hornoId]: { estado, desde: Date.now() } } }
  ),

  pushTemp: (temp) => {
    const id = get().hornoActivoId
    if (!id) return
    const now = Date.now()
    const prev = get().historialTemps[id] ?? []
    let nuevo = [...prev, { t: now, temp }]
    if (nuevo.length > MAX_HISTORIAL) {
      nuevo = downsamplePorBuckets(nuevo, nuevo[0].t, now, MAX_HISTORIAL)
    }
    const historialTemps = { ...get().historialTemps, [id]: nuevo }
    set({ historialTemps, historialTemp: nuevo })

    if (debounceTimers[id]) clearTimeout(debounceTimers[id])
    debounceTimers[id] = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEYS.CURVA(id), JSON.stringify(nuevo))
      } catch (e) {
        console.error('[pushTemp persist]', e)
      }
    }, 2000)
  },

  reemplazarCurvaCompleta: (hornoId, epoch, desde, tAncla, puntos, f) => {
    const fAplicado = f ?? 1
    const delEquipo = puntos.map(p => ({ t: tAncla + p.m * 60000, temp: p.t }))
    const s = get()
    // Microcorte: el firmware reanuda solo y su buffer arranca de nuevo con el mismo
    // epoch. Conservar los puntos previos al primero del buffer en vez de pisarlos.
    const prevEpoch = s.curvaEpochMap[hornoId] ?? null
    const previo = s.historialTemps[hornoId] ?? []
    let historial = delEquipo
    let tInicioFinal = tAncla
    if (previo.length > 0 && prevEpoch !== null && prevEpoch === epoch && delEquipo.length > 0) {
      const conservados = previo.filter(p => p.t < delEquipo[0].t)
      historial = [...conservados, ...delEquipo]
      if (historial.length > MAX_HISTORIAL) {
        historial = downsamplePorBuckets(historial, historial[0].t, Date.now(), MAX_HISTORIAL)
      }
      const tPrevio = s.tIniciosMap[hornoId]
      if (conservados.length > 0 && tPrevio != null) tInicioFinal = tPrevio
    }
    const historialTemps = { ...s.historialTemps, [hornoId]: historial }
    const curvaEpochMap  = { ...s.curvaEpochMap, [hornoId]: epoch }
    const curvaDesdeMap  = { ...s.curvaDesdeMap, [hornoId]: desde }
    const curvaFactorMap = { ...s.curvaFactorMap, [hornoId]: fAplicado }
    const tIniciosMap    = { ...s.tIniciosMap, [hornoId]: tInicioFinal }
    set({ historialTemps, historialTemp: historial, curvaEpochMap, curvaDesdeMap, curvaFactorMap, tIniciosMap })
    try {
      localStorage.setItem(STORAGE_KEYS.CURVA(hornoId), JSON.stringify(historial))
      localStorage.setItem(STORAGE_KEYS.CURVA_META(hornoId), JSON.stringify({ epoch, desde, t0: tInicioFinal, f: fAplicado }))
    } catch (e) {
      console.error('[reemplazarCurvaCompleta persist]', e)
    }
  },

  aplicarCurvaFirmware: (hornoId, resp) => {
    const id = hornoId
    const epochPrevio = get().curvaEpochMap[id] ?? null
    const esNuevoEpoch = epochPrevio === null || epochPrevio !== resp.epoch
    // Re-base: el equipo movió el origen de su reloj (reanudación). Necesita el primer
    // punto del buffer nuevo: sin puntos en la respuesta no hace nada y espera al próximo poll.
    get().rebasarCurva(id, resp, resp.pts[0]?.m)
    let ancla = anclaCurva(resp)
    const guardada = anclaGuardada(get().tIniciosMap[id], id, resp.epoch)
    // Sin t0 (firmware viejo) el ancla sale de epoch. Si la guardada ya fue re-basada
    // (difiere de epoch más que el umbral), conservarla: el poll no deshace el re-base.
    const t0Valido = resp.t0 !== undefined && resp.t0 > UNIX_MINIMO
    if (!t0Valido && !esNuevoEpoch && ancla !== null && guardada !== null
        && Math.abs(guardada - ancla) > UMBRAL_REBASE_MS) ancla = guardada
    // Microcorte: mismo epoch pero el buffer del firmware volvio a cero (total < desde).
    // Pedir desde 0 en el proximo poll sin tocar el historial.
    const desdePrevio = get().curvaDesdeMap[id] ?? 0
    // Decimación del firmware (curvaFactor "f" distinto con el mismo epoch): el buffer se achicó
    // pero total puede seguir >= desde y se saltearían puntos. Se trata igual que el microcorte.
    // resp.desde === desdePrevio descarta respuestas viejas. Firmware sin "f" vale 1.
    const fResp   = resp.f ?? 1
    const fPrevio = get().curvaFactorMap[id] ?? 1
    const cambioFactor = !esNuevoEpoch && resp.desde === desdePrevio && fResp !== fPrevio
    if (!esNuevoEpoch && (resp.total < desdePrevio || cambioFactor)) {
      set(s => ({
        curvaDesdeMap: { ...s.curvaDesdeMap, [id]: 0 },
        curvaFactorMap: { ...s.curvaFactorMap, [id]: fResp },
      }))
      // Ancla guardada primero: el re-base (si toca) todavía no corrió y la necesita intacta.
      const t0Meta = guardada ?? ancla ?? undefined
      try {
        localStorage.setItem(STORAGE_KEYS.CURVA_META(id), JSON.stringify({ epoch: resp.epoch, desde: 0, t0: t0Meta, f: fResp }))
      } catch (e) {
        console.error('[aplicarCurvaFirmware meta persist]', e)
      }
      return
    }
    if (!esNuevoEpoch && resp.pts.length === 0) return
    // Respuesta de poll emitido antes de un reemplazo/merge: su desde ya no es el vigente.
    if (!esNuevoEpoch && resp.desde !== desdePrevio) return

    // Si el proceso reinició por "continuar" tras corte de luz, preservar los datos
    // históricos previos al corte como base para el nuevo epoch.
    const esContinuar = get().continuarEpoch[id] ?? false
    if (esNuevoEpoch && esContinuar) {
      set(s => ({ continuarEpoch: { ...s.continuarEpoch, [id]: false } }))
    }

    // Ancla real: preferir la del firmware (t0, o epoch = hist_timestamp_inicio, Unix real)
    // sobre heurísticas de reloj del cliente. Mismo valor para cualquier dispositivo,
    // sin importar cuándo se conectó — corrige corrimiento del cero entre dispositivos.
    // Umbral 1700000000 (~nov 2023): un millis() que lo cruce necesitaría >2 años
    // de uptime sin reboot, descarta falso positivo en modo Conexión Directa.
    const epochValido = ancla !== null
    const tGuardado = get().tIniciosMap[id] ?? null
    let t0 = ancla ?? (tGuardado ?? Date.now())
    // t0 del firmware oscila ±1 s entre respuestas (dos truncados a segundos):
    // si coincide con el ancla guardada, conservarla para no correr los puntos.
    if (t0Valido && tGuardado !== null && Math.abs(t0 - tGuardado) <= 2000) t0 = tGuardado
    // Post corte de luz sin epoch válido (NTP no sincronizado aún al reiniciar):
    // fallback a heurística previa — T_continue estimado desde tiempo actual.
    if (!epochValido && esNuevoEpoch && esContinuar) {
      const lastM = resp.pts.length > 0 ? resp.pts[resp.pts.length - 1].m : 0
      t0 = Date.now() - lastM * 60000
    }

    // Al detectar el nuevo epoch post-continuación, descartar los pts del fetch viejo
    // (pedíamos desde=N del epoch anterior; reset a 0 para re-fetchear el nuevo desde el inicio).
    // Lo mismo con epoch nuevo sin "continuar" si el fetch no arrancó en 0 (desde quedó de la
    // horneada anterior): historial vacío y desde=0, el próximo poll trae la curva entera.
    const descartarFetch = esNuevoEpoch && (esContinuar || resp.desde > 0)
    const puntosNuevos = descartarFetch
      ? []
      : resp.pts.map(p => ({ t: t0 + p.m * 60000, temp: p.t }))
    let prev = (esNuevoEpoch && !esContinuar) ? [] : (get().historialTemps[id] ?? [])
    // Buffer releido desde 0 (post microcorte): descartar lo que se solapa, sin duplicados ni desorden
    if (!esNuevoEpoch && resp.desde === 0 && puntosNuevos.length > 0 && prev.length > 0) {
      prev = prev.filter(p => p.t < puntosNuevos[0].t)
    }
    const combinado = [...prev, ...puntosNuevos]
    const now = Date.now()
    // Usar el primer punto de la historia completa como base para el downsample
    // (no T_continue) para preservar los puntos pre-corte de luz.
    const t0Downsample = combinado.length > 0 ? combinado[0].t : t0
    const nuevo = combinado.length > MAX_HISTORIAL
      ? downsamplePorBuckets(combinado, t0Downsample, now, MAX_HISTORIAL)
      : combinado

    const historialTemps = { ...get().historialTemps, [id]: nuevo }
    const curvaEpochMap  = { ...get().curvaEpochMap, [id]: resp.epoch }
    // Fetch descartado: resetear desde=0 para re-fetchear el nuevo epoch desde el inicio.
    const curvaDesdeMap = descartarFetch
      ? { ...get().curvaDesdeMap, [id]: 0 }
      : { ...get().curvaDesdeMap, [id]: resp.desde + resp.pts.length }
    const curvaFactorMap = { ...get().curvaFactorMap, [id]: fResp }
    const tIniciosMap    = { ...get().tIniciosMap, [id]: t0 }
    set({ historialTemps, historialTemp: nuevo, curvaEpochMap, curvaDesdeMap, curvaFactorMap, tIniciosMap })

    const desdeGuardar = descartarFetch ? 0 : resp.desde + resp.pts.length
    try {
      localStorage.setItem(
        STORAGE_KEYS.CURVA_META(id),
        JSON.stringify({ epoch: resp.epoch, desde: desdeGuardar, t0, f: fResp })
      )
    } catch (e) {
      console.error('[aplicarCurvaFirmware meta persist]', e)
    }
    if (debounceTimers[id]) clearTimeout(debounceTimers[id])
    debounceTimers[id] = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEYS.CURVA(id), JSON.stringify(nuevo))
      } catch (e) {
        console.error('[aplicarCurvaFirmware persist]', e)
      }
    }, 2000)
  },

  rebasarCurva: (hornoId, resp, primerM) => {
    // Solo con t0 (del firmware, o sintético armado en resincronizarCurvaReal).
    if (resp.t0 === undefined || resp.t0 <= UNIX_MINIMO) return false
    // Sin puntos nuevos no se sabe dónde arranca el buffer: esperar al primer poll con puntos.
    if (primerM === undefined) return false
    const ancla = resp.t0 * 1000
    const s = get()
    // Misma horneada (o "continuar" pendiente): una horneada nueva reemplaza todo por su cuenta.
    const mismoEpoch = (s.curvaEpochMap[hornoId] ?? null) === resp.epoch
    if (!mismoEpoch && !(s.continuarEpoch[hornoId] ?? false)) return false
    const tPrevio = anclaGuardada(s.tIniciosMap[hornoId], hornoId, resp.epoch)
    if (tPrevio === null || Math.abs(ancla - tPrevio) <= UMBRAL_REBASE_MS) return false

    console.log('[CURVA_REBASE]', hornoId, 'ancla', tPrevio, '→', ancla)
    // Puntos previos al buffer nuevo: trasladarlos con el ancla para que queden en su
    // minuto de programa original. Los que ya están en el reloj nuevo no se tocan.
    const delta = ancla - tPrevio
    const tCorte = ancla + primerM * 60000
    const historial: { t: number; temp: number }[] = []
    for (const p of s.historialTemps[hornoId] ?? []) {
      if (p.t >= tCorte - 60000) { historial.push(p); continue }
      const t = p.t + delta
      // Trasladado que cae sobre el buffer nuevo: se solapa, queda el del equipo.
      if (t < tCorte) historial.push({ t, temp: p.temp })
    }
    historial.sort((a, b) => a.t - b.t)
    const historialTemps = { ...s.historialTemps, [hornoId]: historial }
    const tIniciosMap = { ...s.tIniciosMap, [hornoId]: ancla }
    const esActivo = s.hornoActivoId === hornoId
    set({ historialTemps, tIniciosMap, ...(esActivo ? { historialTemp: historial } : {}) })

    // Teórica: la anclada al origen viejo ya no vale → recalcular con el ancla nueva
    // (mismo programa y misma temperatura de arranque que usa el equipo al reconstruir).
    const programa = s.programasActivos[hornoId] ?? null
    const tempInicio = s.tempIniciosMap[hornoId] ?? null
    if (programa && tempInicio !== null) {
      const puntos = calcularCurvaPrograma(programa.pasos, tempInicio, ancla)
      const puntosTeoricosMap = { ...get().puntosTeoricosMap, [hornoId]: puntos }
      set({ puntosTeoricosMap, ...(esActivo ? { puntosTeoricos: puntos, tInicio: ancla } : {}) })
    }
    try {
      if (programa && tempInicio !== null) {
        const anclaNueva: AnclaStorage = { timestampInicio: ancla, tempInicio, programa }
        localStorage.setItem(STORAGE_KEYS.INICIO(hornoId), JSON.stringify(anclaNueva))
      }
      localStorage.setItem(STORAGE_KEYS.CURVA(hornoId), JSON.stringify(historial))
      localStorage.setItem(STORAGE_KEYS.CURVA_META(hornoId), JSON.stringify({
        epoch: s.curvaEpochMap[hornoId] ?? resp.epoch, desde: s.curvaDesdeMap[hornoId] ?? 0, t0: ancla,
        f: s.curvaFactorMap[hornoId] ?? 1,
      }))
    } catch (e) {
      console.error('[rebasarCurva persist]', e)
    }
    return true
  },

  flushHistorial: () => {
    const id = get().hornoActivoId
    if (!id) return
    if (debounceTimers[id]) {
      clearTimeout(debounceTimers[id])
      debounceTimers[id] = undefined as any
    }
    const nuevo = get().historialTemps[id] ?? []
    if (nuevo.length > 0) {
      try {
        localStorage.setItem(STORAGE_KEYS.CURVA(id), JSON.stringify(nuevo))
      } catch (e) {
        console.error('[flushHistorial]', e)
      }
    }
  },

  resetHistorial: () => {
    const id = get().hornoActivoId
    if (!id) return
    try {
      localStorage.removeItem(STORAGE_KEYS.CURVA(id))
      localStorage.removeItem(STORAGE_KEYS.CURVA_META(id))
    } catch {}
    const historialTemps = { ...get().historialTemps, [id]: [] }
    const curvaEpochMap  = { ...get().curvaEpochMap, [id]: null }
    const curvaDesdeMap  = { ...get().curvaDesdeMap, [id]: 0 }
    const curvaFactorMap = { ...get().curvaFactorMap, [id]: 1 }
    const continuarEpoch = { ...get().continuarEpoch, [id]: false }
    set({ historialTemps, historialTemp: [], curvaEpochMap, curvaDesdeMap, curvaFactorMap, continuarEpoch })
  },

  setProgramas: (p) => {
    const id = get().hornoActivoId
    if (!id) return
    localStorage.setItem(STORAGE_KEYS.PROGRAMAS_CACHE(id), JSON.stringify(p))
    const programasCache = { ...get().programasCache, [id]: p }
    set({ programasCache, programas: p })
  },

  setCurvaTeorica: (programa, puntos, tInicio, tempInicio) => {
    const id = get().hornoActivoId
    if (!id) return
    get().limpiarSnapshot(id)
    const ancla: AnclaStorage = { timestampInicio: tInicio, tempInicio, programa }
    localStorage.setItem(STORAGE_KEYS.INICIO(id), JSON.stringify(ancla))

    const yMaxTeorico = Math.ceil(Math.max(...puntos.map(p => p.temp)) + 40)
    localStorage.setItem(STORAGE_KEYS.ULTIMO_YMAX(id), String(yMaxTeorico))

    const s = get()
    const programasActivos = { ...s.programasActivos, [id]: programa }
    const puntosTeoricosMap = { ...s.puntosTeoricosMap, [id]: puntos }
    const tIniciosMap = { ...s.tIniciosMap, [id]: tInicio }
    const tempIniciosMap = { ...s.tempIniciosMap, [id]: tempInicio }
    const ultimosYMax = { ...s.ultimosYMax, [id]: yMaxTeorico }

    const histPrevio = s.historialTemps[id] ?? []
    const historialTemps = histPrevio.length === 0
      ? { ...s.historialTemps, [id]: [{ t: tInicio, temp: tempInicio }] }
      : s.historialTemps
    const historialActivo = historialTemps[id] ?? histPrevio

    set({
      programasActivos, puntosTeoricosMap, tIniciosMap, tempIniciosMap, ultimosYMax,
      programaActivo: programa, puntosTeoricos: puntos, tInicio, tempInicio,
      ultimoYMax: yMaxTeorico,
      historialTemps, historialTemp: historialActivo,
    })
  },

  clearCurvaTeorica: () => {
    const id = get().hornoActivoId
    if (!id) return
    get().guardarSnapshot()
    localStorage.removeItem(STORAGE_KEYS.INICIO(id))

    const s = get()
    const programasActivos = { ...s.programasActivos, [id]: null }
    const puntosTeoricosMap = { ...s.puntosTeoricosMap, [id]: [] }
    const tIniciosMap = { ...s.tIniciosMap, [id]: null }
    const tempIniciosMap = { ...s.tempIniciosMap, [id]: null }
    set({
      programasActivos, puntosTeoricosMap, tIniciosMap, tempIniciosMap,
      programaActivo: null, puntosTeoricos: [], tInicio: null, tempInicio: null,
    })
  },

  setUltimoYMax: (id, ymax) => {
    localStorage.setItem(STORAGE_KEYS.ULTIMO_YMAX(id), String(ymax))
    const s = get()
    const ultimosYMax = { ...s.ultimosYMax, [id]: ymax }
    const ultimoYMax = s.hornoActivoId === id ? ymax : s.ultimoYMax
    set({ ultimosYMax, ultimoYMax })
  },

  guardarSnapshot: () => {
    const s = get()
    const id = s.hornoActivoId
    if (!id) return
    const puntosTeoricoActuales = s.puntosTeoricosMap[id] ?? []
    const histActual = s.historialTemps[id] ?? []
    const esPrograma = puntosTeoricoActuales.length > 1
    if (histActual.length === 0 && !esPrograma) return
    // Preferir el primer punto real del historial como tInicio — en horneadas que
    // continuaron tras corte de luz, tIniciosMap puede apuntar a T_continue (≠ T_start).
    const tInicioActual = histActual[0]?.t ?? s.tIniciosMap[id] ?? Date.now()
    const lastDataT = histActual.length > 0 ? histActual[histActual.length - 1].t : tInicioActual
    const snap: Snapshot = {
      modo: esPrograma ? 'programa' : 'directa',
      programa: esPrograma ? (s.programasActivos[id] ?? null) : null,
      puntosTeoricos: puntosTeoricoActuales,
      historialTemp: histActual,
      tInicio: tInicioActual,
      xAhoraFinal: (lastDataT - tInicioActual) / 60000,
      // Que el estado sea terminal no alcanza: terminada la marca asegurarCurvaFinal con la curva completa
      terminada: false,
      ...(s.curvaEpochMap[id] != null ? { epoch: s.curvaEpochMap[id]! } : {}),
    }
    try { localStorage.setItem(STORAGE_KEYS.SNAPSHOT(id), JSON.stringify(snap)) } catch {}
    const snapshots = { ...s.snapshots, [id]: snap }
    set({ snapshots, snapshot: snap })
  },

  limpiarSnapshot: (id) => {
    localStorage.removeItem(STORAGE_KEYS.SNAPSHOT(id))
    const s = get()
    const snapshots = { ...s.snapshots, [id]: null }
    const snapshot = s.hornoActivoId === id ? null : s.snapshot
    set({ snapshots, snapshot })
  },

  marcarContinuar: (hornoId) => {
    set(s => ({ continuarEpoch: { ...s.continuarEpoch, [hornoId]: true } }))
  },

  loadCurvaFromStorage: () => {
    const id = get().hornoActivoId
    if (!id) return

    // Curva real + epoch/desde: independiente de si hay programa (cubre Conexión Directa)
    try {
      const metaRaw = localStorage.getItem(STORAGE_KEYS.CURVA_META(id))
      if (metaRaw) {
        const meta = JSON.parse(metaRaw) as { epoch: number; desde: number; t0?: number; f?: number }
        const curvaEpochMap = { ...get().curvaEpochMap, [id]: meta.epoch }
        const curvaDesdeMap = { ...get().curvaDesdeMap, [id]: meta.desde }
        const curvaFactorMap = { ...get().curvaFactorMap, [id]: meta.f ?? 1 }
        const tIniciosMap = meta.t0
          ? { ...get().tIniciosMap, [id]: meta.t0 }
          : get().tIniciosMap
        set({ curvaEpochMap, curvaDesdeMap, curvaFactorMap, tIniciosMap })
      }
      const rawCurva = localStorage.getItem(STORAGE_KEYS.CURVA(id))
      if (rawCurva) {
        const historial = JSON.parse(rawCurva) as { t: number; temp: number }[]
        const historialTemps = { ...get().historialTemps, [id]: historial }
        set({ historialTemps, historialTemp: historial })
      }
    } catch (e) {
      console.error('[loadCurvaFromStorage curva real]', e)
    }

    // Curva teórica: solo si hay programa ancla guardado
    const raw = localStorage.getItem(STORAGE_KEYS.INICIO(id))
    if (!raw) return
    try {
      const ancla = JSON.parse(raw) as AnclaStorage
      const puntos = calcularCurvaPrograma(
        ancla.programa.pasos,
        ancla.tempInicio,
        ancla.timestampInicio
      )
      const s = get()
      const programasActivos = { ...s.programasActivos, [id]: ancla.programa }
      const puntosTeoricosMap = { ...s.puntosTeoricosMap, [id]: puntos }
      const tIniciosMap = { ...s.tIniciosMap, [id]: ancla.timestampInicio }
      const tempIniciosMap = { ...s.tempIniciosMap, [id]: ancla.tempInicio }
      set({
        programasActivos, puntosTeoricosMap, tIniciosMap, tempIniciosMap,
        programaActivo: ancla.programa,
        puntosTeoricos: puntos,
        tInicio: ancla.timestampInicio,
        tempInicio: ancla.tempInicio,
      })
    } catch (e) {
      console.error('[loadCurvaFromStorage]', e)
    }
  },

  loadFromStorage: () => {
    // Intentar cargar lista multi-horno primero
    const listaRaw = localStorage.getItem(STORAGE_KEYS.HORNOS_LISTA)
    if (listaRaw) {
      try {
        const hornos = JSON.parse(listaRaw) as Horno[]
        if (hornos.length === 0) return

        const passwords: Record<string, string> = {}
        for (const h of hornos) {
          const p = localStorage.getItem(STORAGE_KEYS.PASS(h.hornoId))
          if (p) passwords[h.hornoId] = p
          const ip = localStorage.getItem(STORAGE_KEYS.IP_CACHE(h.hornoId))
          if (ip) h.ip = ip
          const pot = localStorage.getItem(STORAGE_KEYS.POTENCIA(h.hornoId))
          if (pot) h.potencia = Number(pot)
        }

        const programasCache: Record<string, Programa[]> = {}
        const programasActivos: Record<string, Programa | null> = {}
        const tIniciosMap: Record<string, number | null> = {}
        const tempIniciosMap: Record<string, number | null> = {}
        const historialTemps: Record<string, { t: number; temp: number }[]> = {}
        const puntosTeoricosMap: Record<string, PuntoCurva[]> = {}
        const ultimosYMax: Record<string, number> = {}
        const snapshots: Record<string, Snapshot | null> = {}

        for (const h of hornos) {
          const id = h.hornoId

          const ymaxRaw = localStorage.getItem(STORAGE_KEYS.ULTIMO_YMAX(id))
          if (ymaxRaw) ultimosYMax[id] = Number(ymaxRaw)

          const snapRaw = localStorage.getItem(STORAGE_KEYS.SNAPSHOT(id))
          const snapValido = parseSnapshotValido(snapRaw)
          if (snapValido) snapshots[id] = snapValido

          const progValido = parseProgramasCacheValido(localStorage.getItem(STORAGE_KEYS.PROGRAMAS_CACHE(id)))
          if (progValido) programasCache[id] = progValido

          const curvaRaw = localStorage.getItem(STORAGE_KEYS.CURVA(id))
          if (curvaRaw) {
            try { historialTemps[id] = JSON.parse(curvaRaw) as { t: number; temp: number }[] } catch {}
          }

          const inicioRaw = localStorage.getItem(STORAGE_KEYS.INICIO(id))
          if (inicioRaw) {
            try {
              const ancla = JSON.parse(inicioRaw) as AnclaStorage
              programasActivos[id] = ancla.programa
              tIniciosMap[id] = ancla.timestampInicio
              tempIniciosMap[id] = ancla.tempInicio
              puntosTeoricosMap[id] = calcularCurvaPrograma(
                ancla.programa.pasos,
                ancla.tempInicio,
                ancla.timestampInicio
              )
            } catch {}
          }
        }

        // Horno activo: preferir el que estaba activo antes (HORNO_ID legacy)
        const lastId = localStorage.getItem(STORAGE_KEYS.HORNO_ID)
        const hornoActivoId = (lastId && hornos.some(h => h.hornoId === lastId))
          ? lastId
          : hornos[0].hornoId

        const maps: MapsPartial = {
          hornos, hornoActivoId, passwords, estados: {},
          historialTemps, programasCache, programasActivos,
          puntosTeoricosMap, tIniciosMap, tempIniciosMap,
          ultimosYMax, snapshots,
        }
        set({ ...maps, ...derivar(maps) })
        return
      } catch (e) {
        console.error('[loadFromStorage lista]', e)
      }
    }

    // Migración desde storage single-horno legacy
    const id = localStorage.getItem(STORAGE_KEYS.HORNO_ID)
    if (!id) return
    const pass = localStorage.getItem(STORAGE_KEYS.PASS(id))
    if (!pass) return
    const ip = localStorage.getItem(STORAGE_KEYS.IP_CACHE(id)) ?? undefined
    const pot = localStorage.getItem(STORAGE_KEYS.POTENCIA(id))

    const horno: Horno = {
      hornoId: id,
      nombre: `Horno ${id.slice(-6)}`,
      ip,
      potencia: pot ? Number(pot) : undefined,
    }
    const hornos = [horno]
    persistirLista(hornos)

    const passwords = { [id]: pass }
    const programasCache: Record<string, Programa[]> = {}
    const programasActivos: Record<string, Programa | null> = {}
    const tIniciosMap: Record<string, number | null> = {}
    const tempIniciosMap: Record<string, number | null> = {}
    const historialTemps: Record<string, { t: number; temp: number }[]> = {}
    const puntosTeoricosMap: Record<string, PuntoCurva[]> = {}
    const ultimosYMax: Record<string, number> = {}
    const snapshots: Record<string, Snapshot | null> = {}

    const ymaxRaw = localStorage.getItem(STORAGE_KEYS.ULTIMO_YMAX(id))
    if (ymaxRaw) ultimosYMax[id] = Number(ymaxRaw)

    const snapRaw = localStorage.getItem(STORAGE_KEYS.SNAPSHOT(id))
    const snapValido = parseSnapshotValido(snapRaw)
    if (snapValido) snapshots[id] = snapValido

    const progValido = parseProgramasCacheValido(localStorage.getItem(STORAGE_KEYS.PROGRAMAS_CACHE(id)))
    if (progValido) programasCache[id] = progValido

    const curvaRaw = localStorage.getItem(STORAGE_KEYS.CURVA(id))
    if (curvaRaw) {
      try { historialTemps[id] = JSON.parse(curvaRaw) as { t: number; temp: number }[] } catch {}
    }

    const inicioRaw = localStorage.getItem(STORAGE_KEYS.INICIO(id))
    if (inicioRaw) {
      try {
        const ancla = JSON.parse(inicioRaw) as AnclaStorage
        programasActivos[id] = ancla.programa
        tIniciosMap[id] = ancla.timestampInicio
        tempIniciosMap[id] = ancla.tempInicio
        puntosTeoricosMap[id] = calcularCurvaPrograma(
          ancla.programa.pasos,
          ancla.tempInicio,
          ancla.timestampInicio
        )
      } catch {}
    }

    const maps: MapsPartial = {
      hornos, hornoActivoId: id, passwords, estados: {},
      historialTemps, programasCache, programasActivos,
      puntosTeoricosMap, tIniciosMap, tempIniciosMap,
      ultimosYMax, snapshots,
    }
    set({ ...maps, ...derivar(maps) })
  },
}))
