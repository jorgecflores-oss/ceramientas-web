import mqtt, { type MqttClient } from 'mqtt'
import { MQTT_BROKER, MQTT_USER, MQTT_PASS, STORAGE_KEYS } from '../utils/constants'
import type { EstadoMQTT, NotifMQTT } from '../types/horno'

type Pendiente = {
  resolve: (v: { status: number; data: unknown }) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const pendientes = new Map<string, Pendiente>()
const _tsEstado = new Map<string, number>()

// Vigilancia del estado por topic (ver vigilarEstadoMQTT): cuándo toca reconectar y cuántas veces se hizo sin éxito
const SILENCIO_ESTADO_MS = 60_000
const ESPERAS_RECONEXION_MS = [60_000, 120_000, 240_000, 300_000]
const MARGEN_PENDIENTES_MS = 30_000
const _vigilancia = new Map<string, { intentos: number; proximo: number }>()

let client: MqttClient | null = null
let conectado = false
let _lastMessageTs = 0  // timestamp del último mensaje recibido (cualquier topic)
const subsEstado     = new Map<string, (data: EstadoMQTT) => void>()
const subsNotif      = new Map<string, (data: NotifMQTT) => void>()
const subsCurvaMeta  = new Map<string, (payload: string | null) => void>()
// LWT del firmware: ceramientas/{hornoId}/online ("1" online, "0" offline, retenido). Firmware viejo no lo publica.
const subsOnline     = new Map<string, (valor: 'online' | 'offline') => void>()
let descubrimientoHandler: ((topic: string, payloadTxt: string) => void) | null = null

export function iniciarMQTT() {
  if (client) return
  const c = client = mqtt.connect(MQTT_BROKER, {
    username: MQTT_USER,
    password: MQTT_PASS,
    keepalive: 30,
    reconnectPeriod: 2000,
    connectTimeout: 10000,
    clean: true,
  })

  // Los eventos de un cliente ya reemplazado se ignoran: su 'close' puede llegar tarde y
  // dejaría `conectado` en false con el cliente nuevo funcionando.
  client.on('connect', () => {
    if (client !== c) return
    conectado = true
    console.log('[MQTT] conectado')
    subsEstado.forEach((_, topic) => client?.subscribe(topic))
    subsNotif.forEach((_, topic) => client?.subscribe(topic))
    subsCurvaMeta.forEach((_, topic) => client?.subscribe(topic))
    subsOnline.forEach((_, topic) => client?.subscribe(topic, { qos: 1 }))  // el retenido trae el último valor
    client?.subscribe('ceramientas/+/res', { qos: 1 })
    // Descubrimiento en curso (vincular): si el WebSocket reconectó a mitad, volver a suscribir los comodines
    if (descubrimientoHandler) {
      client?.subscribe('ceramientas/+/online', { qos: 1 })
      client?.subscribe('ceramientas/+/estado', { qos: 0 })
    }
  })

  client.on('close', () => {
    if (client !== c) return
    conectado = false
    console.log('[MQTT] cerrado')
  })

  client.on('error', (err) => {
    console.error('[MQTT] error', err)
  })

  client.on('message', (topic, payload) => {
    if (client !== c) return
    _lastMessageTs = Date.now()
    if (descubrimientoHandler) descubrimientoHandler(topic, payload.toString())
    if (topic.endsWith('/res')) {
      if (payload.length === 0) return
      try {
        console.log('[MQTT] /res payload raw:', payload.toString())
        console.log('[MQTT] /res payload length:', payload.length)
        const msg = JSON.parse(payload.toString())
        const pend = pendientes.get(msg.reqId)
        if (!pend) return
        clearTimeout(pend.timer)
        pendientes.delete(msg.reqId)
        pend.resolve({ status: msg.status, data: msg.data })
      } catch (e) {
        console.error('[MQTT] parse res error', e)
        // JSON inválido: si se puede recuperar el reqId, fallar el pedido ya en vez de esperar al timeout
        const m = payload.toString().match(/"reqId"\s*:\s*"([^"]+)"/)
        const pend = m ? pendientes.get(m[1]) : undefined
        if (m && pend) {
          clearTimeout(pend.timer)
          pendientes.delete(m[1])
          pend.reject(new Error('Respuesta inválida del horno'))
        }
      }
      return
    }
    if (topic.endsWith('/online')) {
      const cbOnline = subsOnline.get(topic)
      if (cbOnline) {
        // Payload vacío u otro distinto de "1"/"0": se ignora
        const txt = payload.toString().trim()
        if (txt === '1') cbOnline('online')
        else if (txt === '0') cbOnline('offline')
        return
      }
    }
    const cbEstado = subsEstado.get(topic)
    if (cbEstado) {
      const now = Date.now()
      const delta = _tsEstado.has(topic) ? now - _tsEstado.get(topic)! : 0
      _tsEstado.set(topic, now)
      _vigilancia.set(topic, { intentos: 0, proximo: now + SILENCIO_ESTADO_MS })
      console.log(`[ESTADO] delta=${delta}ms`)
      try { cbEstado(mapearEstado(JSON.parse(payload.toString()))) }
      catch (e) { console.error('[MQTT] parse estado error', e) }
      return
    }
    const cbNotif = subsNotif.get(topic)
    if (cbNotif) {
      try { cbNotif(JSON.parse(payload.toString()) as NotifMQTT) }
      catch (e) { console.error('[MQTT] parse notif error', e) }
      return
    }
    const cbCurvaMeta = subsCurvaMeta.get(topic)
    if (cbCurvaMeta) {
      cbCurvaMeta(payload.length === 0 ? null : payload.toString())
    }
  })
}

export function suscribirEstado(hornoId: string, cb: (data: EstadoMQTT) => void) {
  const topic = `ceramientas/${hornoId}/estado`
  subsEstado.set(topic, cb)
  // Los 60 s cuentan desde que hay alguien escuchando; se conserva la espera creciente acumulada
  _vigilancia.set(topic, { intentos: _vigilancia.get(topic)?.intentos ?? 0, proximo: Date.now() + SILENCIO_ESTADO_MS })
  if (client && conectado) client.subscribe(topic)
  return () => {
    subsEstado.delete(topic)
    client?.unsubscribe(topic)
  }
}

export function suscribirNotif(hornoId: string, cb: (data: NotifMQTT) => void) {
  const topic = `ceramientas/${hornoId}/notif`
  subsNotif.set(topic, cb)
  if (client && conectado) client.subscribe(topic)
  return () => {
    subsNotif.delete(topic)
    client?.unsubscribe(topic)
  }
}

export function suscribirOnline(hornoId: string, cb: (valor: 'online' | 'offline') => void) {
  const topic = `ceramientas/${hornoId}/online`
  subsOnline.set(topic, cb)
  if (client && conectado) client.subscribe(topic, { qos: 1 })
  return () => {
    subsOnline.delete(topic)
    client?.unsubscribe(topic)
  }
}

export function suscribirCurvaMeta(hornoId: string, cb: (payload: string | null) => void) {
  const topic = `ceramientas/${hornoId}/curvaMeta`
  subsCurvaMeta.set(topic, cb)
  if (client && conectado) client.subscribe(topic)
  return () => {
    subsCurvaMeta.delete(topic)
    client?.unsubscribe(topic)
  }
}

export function publicarComando(hornoId: string, comando: string) {
  if (!client || !conectado) return false
  const topic = `ceramientas/${hornoId}/comando`
  client.publish(topic, comando)
  return true
}

export function estaConectado() {
  return conectado && client?.connected === true
}

export function detenerMQTT() {
  // Forzado: con el socket congelado, un cierre ordenado puede no completarse nunca
  client?.end(true)
  client = null
  conectado = false
}

// Llamar periódicamente con el horno activo. Si no llega su /estado por MQTT en 60 s, reconecta
// aunque HTTP responda y aunque el cliente se crea conectado (WebSocket congelado). Mientras siga
// sin llegar, espera cada vez más (1, 2, 4, 5 min): puede ser el horno el que no tiene internet.
export function vigilarEstadoMQTT(hornoId: string) {
  const topic = `ceramientas/${hornoId}/estado`
  const v = _vigilancia.get(topic)
  if (!client || !v || !subsEstado.has(topic) || descubrimientoHandler) return
  if (document.hidden || navigator.onLine === false) return
  const now = Date.now()
  if (now < v.proximo) return
  // Con un pedido en vuelo se espera un poco: reconectar le haría perder la respuesta
  if (pendientes.size > 0 && now - v.proximo < MARGEN_PENDIENTES_MS) return
  const espera = ESPERAS_RECONEXION_MS[Math.min(v.intentos, ESPERAS_RECONEXION_MS.length - 1)]
  _vigilancia.set(topic, { intentos: v.intentos + 1, proximo: now + espera })
  console.warn(`[MQTT] sin estado de ${hornoId}, reconectando (intento ${v.intentos + 1})`)
  detenerMQTT()
  iniciarMQTT()
}

// Descubre hornos publicando en el broker. Dos fuentes:
//  - /online (retenido, firmware 3.6.7+): llega al instante al suscribirse. "0" = horno caído, se ignora.
//  - /estado (sin retain): en reposo el firmware publica cada 30 s. Respaldo para firmware viejo.
// espera: al aparecer el primer horno con coincide() true, espera graciaMs más (para detectar choques
// de código de 4 caracteres) y termina.
export async function descubrirHornosMQTT(
  timeoutMs: number = 15000,
  onFound?: (hornoId: string) => void,
  cortarSi?: (hornoId: string) => boolean,   // true → termina ya, sin esperar el timeout
  espera?: { coincide: (hornoId: string) => boolean; graciaMs: number }
): Promise<string[]> {
  // Mismo criterio que mqttRequest: WebSocket congelado por Android (conectado pero sin mensajes >60s) → reconectar.
  if (estaConectado() && _lastMessageTs > 0 && Date.now() - _lastMessageTs > 60_000) {
    detenerMQTT()
    iniciarMQTT()
  }
  // Al volver de la red CERAMIENTAS_XXXX al WiFi de casa el WebSocket puede estar reconectando: esperar hasta 8 s.
  const inicioEspera = Date.now()
  while (!estaConectado() && Date.now() - inicioEspera < 8000) {
    await new Promise(r => setTimeout(r, 200))
  }
  return new Promise((resolve) => {
    if (!estaConectado()) {
      resolve([])
      return
    }
    const encontrados = new Set<string>()
    let terminado = false
    let graciaTimer: ReturnType<typeof setTimeout> | null = null
    const terminar = () => {
      if (terminado) return
      terminado = true
      clearTimeout(timer)
      if (graciaTimer) clearTimeout(graciaTimer)
      descubrimientoHandler = null
      client?.unsubscribe('ceramientas/+/estado')
      client?.unsubscribe('ceramientas/+/online')
      console.log('[DESC] terminado, encontrados:', Array.from(encontrados))
      resolve(Array.from(encontrados))
    }
    const timer = setTimeout(terminar, timeoutMs)
    descubrimientoHandler = (topic: string, payloadTxt: string) => {
      console.log('[DESC] topic recibido:', topic)
      let id: string | null = null
      const mEstado = topic.match(/^ceramientas\/([^/]+)\/estado$/)
      const mOnline = topic.match(/^ceramientas\/([^/]+)\/online$/)
      if (mEstado) id = mEstado[1]
      else if (mOnline && payloadTxt.trim() === '1') id = mOnline[1]
      if (id && !encontrados.has(id)) {
        encontrados.add(id)
        onFound?.(id)
        if (cortarSi?.(id)) { terminar(); return }
        if (espera && !graciaTimer && espera.coincide(id)) graciaTimer = setTimeout(terminar, espera.graciaMs)
      }
    }
    client!.subscribe('ceramientas/+/online', { qos: 1 })
    client!.subscribe('ceramientas/+/estado', { qos: 0 })
    console.log('[DESC] iniciando suscripcion ceramientas/+/online y ceramientas/+/estado')
  })
}

// Cola por hornoId: el firmware tiene un único slot mt_reqPendiente.
// Si llegan múltiples requests en el mismo mqttClient.loop(), el callback
// sobreescribe los datos de los anteriores → solo el último se procesa.
// La cola garantiza que solo haya un request MQTT en vuelo por hornoId.
const hornoReqChains = new Map<string, Promise<unknown>>()

function chainMqttRequest<T>(hornoId: string, fn: () => Promise<T>): Promise<T> {
  const prev = hornoReqChains.get(hornoId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(() => fn())
  hornoReqChains.set(hornoId, next.catch(() => {}))
  return next
}

export function mqttRequest(
  hornoId: string,
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: string,
  timeoutMs: number = 20000
): Promise<{ status: number; data: unknown }> {
  return chainMqttRequest(hornoId, () => _mqttRequestDirect(hornoId, path, method, body, timeoutMs))
}

async function _mqttRequestDirect(
  hornoId: string,
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: string,
  timeoutMs: number = 20000
): Promise<{ status: number; data: unknown }> {
  // Android puede suspender el WebSocket sin cerrarlo (congelado).
  // Si MQTT reporta conectado pero no llegó ningún mensaje en >60s, forzar reconexión.
  let reconectado = false
  if (estaConectado() && _lastMessageTs > 0 && Date.now() - _lastMessageTs > 60_000) {
    detenerMQTT()
    iniciarMQTT()
    reconectado = true
  }
  const start = Date.now()
  const limiteEspera = reconectado ? 10_000 : 5_000
  while (!estaConectado() && Date.now() - start < limiteEspera) {
    await new Promise(r => setTimeout(r, 200))
  }
  if (!estaConectado()) throw new Error('MQTT no conectado')
  const auth = localStorage.getItem(STORAGE_KEYS.PASS(hornoId))
  if (!auth) throw new Error('Sin password guardada')
  return new Promise((resolve, reject) => {
    const reqId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    const req: Record<string, string> = { reqId, auth, method, path }
    if (body) req.body = body
    const timer = setTimeout(() => {
      pendientes.delete(reqId)
      reject(new Error('Timeout MQTT request'))
    }, timeoutMs)
    pendientes.set(reqId, { resolve, reject, timer })
    const topic = `ceramientas/${hornoId}/req`
    client!.publish(topic, JSON.stringify(req), { qos: 1 })
  })
}

if (typeof window !== 'undefined') {
  (window as unknown as { mqttRequest: typeof mqttRequest }).mqttRequest = mqttRequest
}

function mapearEstado(d: any): EstadoMQTT {
  return {
    temperatura: d.t ?? d.temperatura ?? 0,
    tempObj: d.to ?? d.tempObj ?? 0,
    etapa: d.ea ?? d.etapa ?? 1,
    etapaTotal: d.et ?? d.etapaTotal ?? 1,
    horas: d.h ?? d.horas ?? 0,
    minutos: d.m ?? d.minutos ?? 0,
    restanteMeseta: d.mr ?? d.minutosRestantesMeseta ?? null,
    rele: d.r ?? d.rele ?? false,
    rampaLenta: d.rl ?? d.rampaLenta ?? false,
    rampaLentaSilenciada: d.rls ?? d.rampaLentaSilenciada,
    programadoInicio: d.pi ?? d.programadoInicio,
    programadoIdx: d.pp ?? d.programadoIdx,
    rampaRapida: d.rr ?? d.rampaRapida ?? false,
    corteLuz: d.cl ?? d.corteLuz ?? false,
    termocuplaAbierta: d.tc ?? d.termocuplaAbierta ?? false,
    termocuplaConfirmada: d.tcc ?? d.termocuplaConfirmada ?? false,
    estado: d.e ?? d.estado ?? 'idle',
    zonas: d.zonas ?? undefined,
  }
}
