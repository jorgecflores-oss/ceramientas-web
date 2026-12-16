import { HTTP_TIMEOUT, AP_IP, STORAGE_KEYS, OTA_VERSION_URL } from '../utils/constants'
import type { InfoHorno, Programa, ConfigHorno } from '../types/horno'
import { mqttRequest } from './mqttService'
import { useHornoStore } from '../store/hornoStore'

async function fetchTimeout(url: string, opts: RequestInit = {}, timeout = HTTP_TIMEOUT) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal })
    return res
  } finally {
    clearTimeout(timer)
  }
}

// Login: recibe IP directa, sin hornoId ni cache todavía
export async function getInfo(ip: string): Promise<InfoHorno> {
  const res = await fetchTimeout(`http://${ip}/info`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// Login modo AP: POST directo a IP, con X-Auth de la password derivada (única que puede andar recién reseteado)
export async function postConfigAP(ip: string, pass: string, body: unknown) {
  const res = await fetchTimeout(`http://${ip}/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth': pass },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function scanWifi(hornoId: string) {
  return (await hornoRequest(hornoId, 'wifi/scan', 'GET')).data
}

export async function getEstado(hornoId: string) {
  const resp = await hornoRequest(hornoId, 'estado', 'GET')
  useHornoStore.getState().registrarRespuesta(hornoId, resp.via)
  return resp.data
}

export async function getProgramas(hornoId: string): Promise<Programa[]> {
  // Timeout MQTT acortado a 8s: si el buffer del ESP32 no alcanza para 44 entradas,
  // la respuesta nunca llega — fallar rápido en vez de esperar 20s.
  const resp = await hornoRequest(hornoId, 'programas', 'GET', undefined, 8000)
  useHornoStore.getState().registrarRespuesta(hornoId, resp.via)
  if (!Array.isArray(resp.data)) {
    throw new Error(`Respuesta /programas inválida (${typeof resp.data}) — probable JSON malformado en firmware`)
  }
  return resp.data as Programa[]
}

export async function getHistorial(hornoId: string) {
  return (await hornoRequest(hornoId, 'historial', 'GET')).data
}

export async function deleteHistorial(hornoId: string) {
  return (await hornoRequest(hornoId, 'historial', 'DELETE')).data
}

export async function getCurva(hornoId: string, desde: number = 0, mqttTimeoutMs?: number) {
  const data = (await hornoRequest(hornoId, `curva?desde=${desde}`, 'GET', undefined, mqttTimeoutMs)).data as {
    epoch: number
    t0?: number
    total: number
    f?: number
    desde: number
    pts: { m: number; t: number }[]
    // Firmware futuro: identificador de la horneada y si ya terminó. Ausentes = lógica anterior.
    id?: number | string
    fin?: boolean | number
  } | null
  // Con poca memoria el equipo puede responder 200 con `data` vacío o incompleto: es un error, se reintenta
  if (!data || !Array.isArray(data.pts) || typeof data.total !== 'number' || typeof data.desde !== 'number') {
    throw new Error('Respuesta /curva inválida')
  }
  return data
}

export type CurvaFirmware = Awaited<ReturnType<typeof getCurva>>

export interface OpcionesPaginado {
  // `cancelar.v = true` corta antes de la siguiente página
  cancelar?: { v: boolean }
  // Tope de cada página (ms). Sin valor: sin tope propio.
  topePaginaMs?: number
  // Tope de todo el paginado (ms). Sin valor: sin tope global.
  topeGlobalMs?: number
  // Primera página ya pedida (sonda): se reusa en vez de pedirla de nuevo
  primeraPagina?: CurvaFirmware
}

export interface CurvaPaginada {
  epoch: number
  t0?: number
  total: number
  f: number
  desde: number
  pts: { m: number; t: number }[]
  id?: number | string
  fin?: boolean | number
  // true = se cortó (tope, cancelación o error) antes de cubrir `total`: pts es el tramo inicial bajado
  parcial: boolean
}

// Curva completa del equipo (RAM del controlador): pagina /curva?desde=N hasta cubrir `total`.
// Mismo loop que usaba resincronizarCurvaReal (HornoPage) y que reusa la exportación.
// Si se corta con páginas ya bajadas, las devuelve (parcial = true) en vez de descartarlas;
// si se corta sin ninguna, tira el error (o lo que haya fallado en la primera).
export async function paginarCurvaCompleta(
  hornoId: string,
  opciones: OpcionesPaginado = {}
): Promise<CurvaPaginada> {
  const { cancelar, topePaginaMs, topeGlobalMs, primeraPagina } = opciones
  const tGlobal = Date.now()
  let desde = 0
  let epoch = 0
  let t0: number | undefined
  let id: number | string | undefined
  let fin: boolean | number | undefined
  let total = 0
  let fPrimera = 1  // curvaFactor de la primera página: si el firmware decima mientras se pagina, el próximo poll lo nota
  let pts: { m: number; t: number }[] = []
  let parcial = false
  for (let i = 0; i < 15; i++) {
    if (cancelar?.v || (topeGlobalMs !== undefined && Date.now() - tGlobal > topeGlobalMs)) {
      parcial = pts.length > 0 && desde < total
      if (pts.length === 0) throw new Error('Paginado de curva cortado sin datos')
      break
    }
    const inicio = Date.now()
    let curva: CurvaFirmware
    try {
      if (i === 0 && primeraPagina) {
        curva = primeraPagina
      } else {
        const pedido = getCurva(hornoId, desde, topePaginaMs)
        if (topePaginaMs === undefined) {
          curva = await pedido
        } else {
          let timer: ReturnType<typeof setTimeout> | undefined
          const tope = new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error(`Página de curva sin respuesta en ${topePaginaMs} ms`)), topePaginaMs)
          })
          pedido.catch(() => { /* si pierde la carrera, el rechazo tardío no debe quedar sin atender */ })
          try { curva = await Promise.race([pedido, tope]) } finally { if (timer !== undefined) clearTimeout(timer) }
        }
      }
    } catch (e) {
      console.warn('[CURVA_PAG]', i, 'falló ms', Date.now() - inicio, e)
      if (pts.length === 0) throw e
      parcial = true
      break
    }
    console.log('[CURVA_PAG]', i, 'pts', curva.pts.length, 'total', curva.total, 'ms', Date.now() - inicio)
    if (i === 0) fPrimera = curva.f ?? 1
    epoch = curva.epoch
    t0 = curva.t0
    id = curva.id
    fin = curva.fin
    total = curva.total
    pts = pts.concat(curva.pts)
    desde = curva.desde + curva.pts.length
    if (curva.pts.length === 0 || desde >= total) break
  }
  // Página vacía antes de tiempo o tope de páginas: tampoco se cubrió el total
  if (desde < total) parcial = true
  return { epoch, t0, id, fin, total, f: fPrimera, desde, pts, parcial }
}

// Registro persistente de eventos del controlador (firmware con GET /eventos). Un evento por
// seq (q); epoch e = 0 si el equipo no tenía hora; m = minuto del reloj de horneada del equipo.
export interface EventoFirmware {
  q: number
  m: number
  e: number
  tp: string
  t: number | null
  et: number
  x?: string
  dt?: number
  ap?: number
}
export interface RespEventos {
  hora_valida: boolean
  hora_fuente: string
  log_ok: boolean
  ahora_epoch: number
  ahora_minuto: number
  id_horneada: number
  perdidos?: number
  total: number
  desde: number
  ev: EventoFirmware[]
}

export async function getEventos(hornoId: string, desde = 0): Promise<RespEventos> {
  const resp = await hornoRequest(hornoId, `eventos?desde=${desde}`, 'GET', undefined, 8000)
  const d = resp.data as RespEventos
  if (!d || !Array.isArray(d.ev)) throw new Error('Respuesta /eventos inválida')
  return d
}

// Todas las páginas de /eventos (el firmware corta a 150 eventos / ~9 KB por respuesta).
export async function getEventosCompletos(hornoId: string, cancelar?: { v: boolean }): Promise<RespEventos> {
  let desde = 0
  let base: RespEventos | null = null
  let ev: EventoFirmware[] = []
  for (let i = 0; i < 10; i++) {
    if (cancelar?.v) break
    const r = await getEventos(hornoId, desde)
    if (base === null) base = r
    ev = ev.concat(r.ev)
    desde += r.ev.length
    if (r.ev.length === 0 || desde >= r.total) break
  }
  if (base === null) throw new Error('Sin respuesta de /eventos')
  return { ...base, ev }
}

// Sin NTP el equipo no tiene fecha: se le manda la hora del celular (el firmware la ignora si ya tiene NTP).
export async function postHora(hornoId: string, epochSeg: number) {
  return (await hornoRequest(hornoId, 'hora', 'POST', JSON.stringify({ epoch: epochSeg }))).data
}

// Inicio programado: el equipo espera y arranca solo. El firmware busca "acepta":true sin espacios
export async function postProgramado(hornoId: string, idx: number, inicioEpochSeg: number, acepta: boolean) {
  return (await hornoRequest(hornoId, 'programado', 'POST', JSON.stringify({ idx, inicio: inicioEpochSeg, acepta }))).data
}

export async function deleteProgramado(hornoId: string) {
  return (await hornoRequest(hornoId, 'programado', 'DELETE')).data
}

export async function consultarInfoMQTT(
  hornoId: string
): Promise<{ ok: boolean; nombre?: string; version?: string; reclamado?: boolean }> {
  try {
    const resp = await mqttRequest(hornoId, 'info', 'GET', undefined, 6000)
    if (resp.status === 200) {
      const data = resp.data as { nombre?: string; version?: string; reclamado?: boolean }
      return { ok: true, nombre: data.nombre, version: data.version, reclamado: data.reclamado }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

export async function getConfig(hornoId: string): Promise<ConfigHorno> {
  const resp = await hornoRequest(hornoId, 'config', 'GET')
  useHornoStore.getState().registrarRespuesta(hornoId, resp.via)
  return resp.data as ConfigHorno
}

export async function postConfig(
  hornoId: string,
  config: { nombre?: string; potencia?: number }
) {
  return (await hornoRequest(hornoId, 'config', 'POST', JSON.stringify(config))).data
}

export async function postComando(hornoId: string, comando: string) {
  return (await hornoRequest(hornoId, 'comando', 'POST', JSON.stringify({ comando }))).data
}

export async function postPrograma(
  hornoId: string,
  idx: number,
  data: { tempFinal?: number; nombre?: string; pasos?: import('../types/horno').Paso[] }
) {
  return (await hornoRequest(hornoId, `programas/${idx}`, 'POST', JSON.stringify(data))).data
}

export async function deletePrograma(hornoId: string, idx: number) {
  return (await hornoRequest(hornoId, `programas/${idx}`, 'DELETE')).data
}

export async function getPrograma(hornoId: string, idx: number): Promise<Programa> {
  return (await hornoRequest(hornoId, `programas/${idx}`, 'GET')).data as Programa
}

export async function postOTA(hornoId: string): Promise<{ ok: boolean; msg?: string }> {
  const result = await hornoRequest(hornoId, 'ota', 'POST', JSON.stringify({}))
  return result.data as { ok: boolean; msg?: string }
}

export async function getOTAStatus(hornoId: string): Promise<{
  version: string; enProgreso: boolean; disponible: boolean; versionNueva: string
} | null> {
  try {
    const ip = resolverCachedIP(hornoId)
    if (!ip) return null
    const password = localStorage.getItem(STORAGE_KEYS.PASS(hornoId)) ?? ''
    const resp = await fetchTimeout(`http://${ip}/ota/status`, {
      headers: { 'X-Auth': password },
    }, 3000)
    if (!resp.ok) return null
    return resp.json() as Promise<{ version: string; enProgreso: boolean; disponible: boolean; versionNueva: string }>
  } catch {
    return null
  }
}

// Exportado para reusar en AjustesScreen, CurvaGrafico, etc.
export { OTA_VERSION_URL }

export async function probeAP(): Promise<boolean> {
  try {
    await fetchTimeout(`http://${AP_IP}/info`, {}, 800)
    return true
  } catch {
    return false
  }
}

export function cacheIP(hornoId: string, ip: string) {
  localStorage.setItem(STORAGE_KEYS.IP_CACHE(hornoId), ip)
}

export function getCachedIP(hornoId: string): string | null {
  return localStorage.getItem(STORAGE_KEYS.IP_CACHE(hornoId))
}

const AP_CACHE = new Map<string, { ip: string; ts: number }>()
const AP_TTL_MS = 60_000
let _apProbeFailedAt = 0  // negativo-cache: no reintentar probe AP por 60s tras fallo

// Cooldown HTTP por hornoId: si un request HTTP falló por red (no por error del firmware),
// saltear directo a MQTT por 30s para no acumular 5s de timeout por iteración en datos móviles.
const _httpFailedTs = new Map<string, number>()
const HTTP_FAIL_COOLDOWN = 30_000

// Lee IP solo de caché (sin probe AP) — para polling frecuente
function resolverCachedIP(hornoId: string): string | null {
  const cached = AP_CACHE.get(hornoId)
  if (cached && Date.now() - cached.ts < AP_TTL_MS) return cached.ip
  return getCachedIP(hornoId)
}

async function resolverIP(hornoId: string): Promise<string | null> {
  const cached = AP_CACHE.get(hornoId)
  if (cached && Date.now() - cached.ts < AP_TTL_MS) return cached.ip

  const now = Date.now()
  if (now - _apProbeFailedAt > AP_TTL_MS) {
    try {
      const resp = await fetch(`http://${AP_IP}/info`, {
        signal: AbortSignal.timeout(500),
      })
      if (resp.ok) {
        const info = await resp.json()
        if (info.hornoId === hornoId) {
          AP_CACHE.set(hornoId, { ip: AP_IP, ts: now })
          return AP_IP
        }
      }
      _apProbeFailedAt = now
    } catch {
      _apProbeFailedAt = now
    }
  }

  return getCachedIP(hornoId)
}

// El equipo respondió 200 con un cuerpo ilegible: no es un problema de red
class RespuestaInvalidaError extends Error {}

class FirmwareError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function autoSanarPassword(hornoId: string): Promise<boolean> {
  const yaConocido = useHornoStore.getState().hornos.some(h => h.hornoId === hornoId)
  if (!yaConocido) return false
  const keyPass = STORAGE_KEYS.PASS(hornoId)
  const passActual = localStorage.getItem(keyPass)
  const derivada = hornoId.slice(-6).toLowerCase()
  const invertida = derivada.split('').reverse().join('')
  const candidata = passActual === derivada ? invertida : derivada
  localStorage.setItem(keyPass, candidata)
  try {
    const resp = await mqttRequest(hornoId, 'config', 'POST', JSON.stringify({ reclamar: true }), 6000)
    if (resp.status === 200) {
      const data = resp.data as { nuevaPass?: string }
      if (data.nuevaPass) localStorage.setItem(keyPass, data.nuevaPass)
      return true
    }
  } catch {
    // sigue abajo a revertir
  }
  if (passActual) localStorage.setItem(keyPass, passActual)
  else localStorage.removeItem(keyPass)
  return false
}

async function hornoRequestInterno(
  hornoId: string,
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: string,
  mqttTimeoutMs?: number
): Promise<{ status: number; data: unknown; via: 'http' | 'mqtt' }> {
  const ip = await resolverIP(hornoId)
  const password = localStorage.getItem(STORAGE_KEYS.PASS(hornoId))

  const httpEnCooldown = Date.now() - (_httpFailedTs.get(hornoId) ?? 0) < HTTP_FAIL_COOLDOWN
  if (ip && password && !httpEnCooldown) {
    try {
      const opts: RequestInit = {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Auth': password,
        },
        signal: AbortSignal.timeout(HTTP_TIMEOUT),
      }
      if (body && method !== 'GET') opts.body = body
      const resp = await fetch(`http://${ip}/${path}`, opts)
      let data: unknown
      try {
        data = await resp.json()
      } catch (e) {
        if (!resp.ok) throw new FirmwareError(`HTTP ${resp.status}`, resp.status)
        // /curva ilegible: repetir el mismo pedido por MQTT solo le duplica la carga al equipo
        if (e instanceof SyntaxError && path.startsWith('curva')) throw new RespuestaInvalidaError('Respuesta /curva inválida')
        throw new Error(`HTTP 200 con JSON inválido en /${path}`)
      }
      if (!resp.ok) {
        const firmwareError = (data as { error?: string }).error
        throw new FirmwareError(firmwareError ?? `HTTP ${resp.status}`, resp.status)
      }
      cacheIP(hornoId, ip)
      _httpFailedTs.delete(hornoId)
      return { status: resp.status, data, via: 'http' }
    } catch (e) {
      if (e instanceof FirmwareError || e instanceof RespuestaInvalidaError) throw e
      // Error de red/timeout: marcar cooldown y caer a MQTT
      _httpFailedTs.set(hornoId, Date.now())
    }
  }

  const resultado = await mqttRequest(hornoId, path, method, body, mqttTimeoutMs)
  if (resultado.status >= 400) {
    const errData = resultado.data as { error?: string }
    throw new FirmwareError(errData?.error ?? `Error ${resultado.status}`, resultado.status)
  }
  return { ...resultado, via: 'mqtt' }
}

export async function hornoRequest(
  hornoId: string,
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: string,
  mqttTimeoutMs?: number
): Promise<{ status: number; data: unknown; via: 'http' | 'mqtt' }> {
  try {
    return await hornoRequestInterno(hornoId, path, method, body, mqttTimeoutMs)
  } catch (e) {
    if (e instanceof FirmwareError && e.status === 401) {
      const sanado = await autoSanarPassword(hornoId)
      if (sanado) return await hornoRequestInterno(hornoId, path, method, body, mqttTimeoutMs)
    }
    throw e
  }
}

export async function verificarHornoMQTT(
  hornoId: string,
  passExplicita?: string
): Promise<{ ok: boolean; nombre?: string; version?: string; razon?: 'ok' | 'timeout' | 'auth' }> {
  const pass = (passExplicita ?? hornoId.slice(-6)).toLowerCase()
  const keyPass = STORAGE_KEYS.PASS(hornoId)
  const passPrevia = localStorage.getItem(keyPass)
  const restaurar = () => {
    if (passPrevia) localStorage.setItem(keyPass, passPrevia)
    else localStorage.removeItem(keyPass)
  }
  const exito = (resp: { data: unknown }) => {
    const data = resp.data as { nombre?: string; version?: string; ip?: string }
    if (data.ip) cacheIP(hornoId, data.ip)
    return { ok: true, nombre: data.nombre, version: data.version, razon: 'ok' as const }
  }
  localStorage.setItem(keyPass, pass)
  try {
    const resp = await mqttRequest(hornoId, 'info', 'GET', undefined, 6000)
    if (resp.status === 200) return exito(resp)
    // Sin pass explícita y 401: probar la derivada invertida (misma convención que autoSanarPassword)
    if (resp.status === 401 && passExplicita === undefined) {
      const invertida = hornoId.slice(-6).toLowerCase().split('').reverse().join('')
      localStorage.setItem(keyPass, invertida)
      const resp2 = await mqttRequest(hornoId, 'info', 'GET', undefined, 6000)
      if (resp2.status === 200) return exito(resp2)
      restaurar()
      return { ok: false, razon: resp2.status === 401 ? 'auth' : undefined }
    }
    restaurar()
    return { ok: false, razon: resp.status === 401 ? 'auth' : undefined }
  } catch {
    // Timeout / MQTT no conectado: se considera falla de conexión
    restaurar()
    return { ok: false, razon: 'timeout' }
  }
}

if (typeof window !== 'undefined') {
  (window as unknown as { hornoRequest: typeof hornoRequest }).hornoRequest = hornoRequest
}

export async function refreshIPCache(hornoId: string): Promise<void> {
  try {
    const resp = await mqttRequest(hornoId, 'info', 'GET', undefined, 8000)
    if (resp.status === 200) {
      const data = resp.data as { ip?: string }
      if (data.ip) cacheIP(hornoId, data.ip)
    }
  } catch {
    // silencioso — no es crítico
  }
}

const CAPACIDAD_ACTUAL = 44

const _revalidando = new Set<string>()

function revalidarProgramasEnBackground(hornoId: string): void {
  if (_revalidando.has(hornoId)) return
  _revalidando.add(hornoId)
  setTimeout(async () => {
    try {
      const ip = getCachedIP(hornoId)
      const password = localStorage.getItem(STORAGE_KEYS.PASS(hornoId))
      if (!ip || !password) return
      const resp = await fetchTimeout(`http://${ip}/programas`, {
        headers: { 'Content-Type': 'application/json', 'X-Auth': password },
      })
      if (!resp.ok) return
      const data = await resp.json() as Programa[]
      if (!Array.isArray(data) || data.length !== CAPACIDAD_ACTUAL) return
      localStorage.setItem(STORAGE_KEYS.PROGRAMAS_CACHE(hornoId), JSON.stringify(data))
      useHornoStore.getState().setProgramas(data)
    } catch {
      // silencioso — revalidación best-effort
    } finally {
      _revalidando.delete(hornoId)
    }
  }, 3000)
}

export async function fetchProgramasOnce(hornoId: string): Promise<Programa[]> {
  // GET /programas devuelve 44 entradas — puede exceder el buffer MQTT del firmware.
  // Si no hay IP en caché, descubrirla vía /info (respuesta pequeña) para preferir HTTP.
  if (!getCachedIP(hornoId)) {
    await refreshIPCache(hornoId).catch(() => {})
  }

  try {
    const programas = await getProgramas(hornoId)
    localStorage.setItem(STORAGE_KEYS.PROGRAMAS_CACHE(hornoId), JSON.stringify(programas))
    return programas
  } catch (e) {
    // Segundo intento: HTTP directo con la IP cacheada, bypaseando el cooldown _httpFailedTs.
    // Necesario cuando MQTT falló por respuesta grande y _httpFailedTs bloqueó el primer HTTP.
    const ip = getCachedIP(hornoId)
    const password = localStorage.getItem(STORAGE_KEYS.PASS(hornoId))
    if (ip && password) {
      try {
        const resp = await fetchTimeout(`http://${ip}/programas`, {
          headers: { 'Content-Type': 'application/json', 'X-Auth': password },
        })
        if (resp.ok) {
          const data = await resp.json() as Programa[]
          if (Array.isArray(data)) {
            localStorage.setItem(STORAGE_KEYS.PROGRAMAS_CACHE(hornoId), JSON.stringify(data))
            return data
          }
        }
      } catch {}
    }

    // Caer a caché local
    const cached = localStorage.getItem(STORAGE_KEYS.PROGRAMAS_CACHE(hornoId))
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as Programa[]
        if (
          Array.isArray(parsed) &&
          parsed.length === CAPACIDAD_ACTUAL &&
          parsed.every(p => p && Array.isArray(p.pasos) && p.pasos.every(
            (paso: unknown) => paso !== null && typeof paso === 'object' &&
              typeof (paso as Record<string, unknown>).velocidad === 'number' &&
              typeof (paso as Record<string, unknown>).temperatura === 'number' &&
              typeof (paso as Record<string, unknown>).tiempo === 'number'
          ))
        ) {
          revalidarProgramasEnBackground(hornoId)
          return parsed
        }
      } catch {}
    }
    throw e
  }
}
