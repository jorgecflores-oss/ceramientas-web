import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { espaciarMismoMinuto } from '../utils/espaciarPuntos'
import { useHornoStore, anclaCurva, UMBRAL_REBASE_MS, UNIX_MINIMO } from '../store/hornoStore'
import { suscribirEstado, suscribirNotif, suscribirCurvaMeta, suscribirOnline, publicarComando, estaConectado, detenerMQTT, iniciarMQTT, vigilarEstadoMQTT } from '../services/mqttService'
import { esperaReintento } from '../utils/reintentos'
import { postComando, getProgramas, getConfig, getEstado, getCurva, refreshIPCache, paginarCurvaCompleta, getEventos, postHora, deleteProgramado } from '../services/hornoService'
import { CurvaGrafico } from '../components/CurvaGrafico'
import { SelectorHorno } from '../components/SelectorHorno'
import { calcularCurvaPrograma } from '../utils/curvaTeorica'
import { matchPrograma } from '../utils/matchPrograma'
import { feedbackBoton } from '../utils/feedback'
import { STORAGE_KEYS } from '../utils/constants'
import { calcularEstadoConexion } from '../utils/conexion'
import { pasoActivo, pasosEfectivos, duracionMinutos, formatearDiaHora, esHoy, mensajeErrorProgramado } from '../utils/programado'
import type { PuntoCurva, Programa } from '../types/horno'
import { esProcesoActivo, esProgramaActivo } from '../types/horno'
import { exportarInformeHorneada, exportarCurvaHorno, resolverProgramaDesdeHistorial } from '../utils/exportarInforme'
import { prepararExportacion } from '../utils/preparaExport'
import { asegurarCurvaFinal, resguardarCurvaAnterior } from '../utils/completarCurva'
import type { ExtraExport } from '../utils/preparaExport'

function mesetaRestante(puntos: PuntoCurva[], ahora: number): { restanteMin: number; progreso: number } | null {
  for (let i = 1; i < puntos.length; i++) {
    const a = puntos[i - 1]
    const b = puntos[i]
    if (b.temp === a.temp && b.t > a.t && ahora >= a.t && ahora <= b.t) {
      return {
        restanteMin: Math.max(0, Math.round((b.t - ahora) / 60000)),
        progreso: (ahora - a.t) / (b.t - a.t),
      }
    }
  }
  return null
}

function LedEstado({ activo, label, color }: { activo: boolean; label: string; color: string }) {
  return (
    <div className="flex flex-col items-center gap-1">
      <div className={`w-3 h-3 rounded-full ${color}`} />
      <span className={`text-xs ${activo ? 'text-white' : 'text-neutral-500'}`}>
        {label}
      </span>
    </div>
  )
}

export function HornoPage() {
  const horno = useHornoStore((s) => s.hornoActivo)
  const pass = useHornoStore((s) => s.password)
  const estado = useHornoStore((s) => s.estado)
  const hornoId = useHornoStore((s) => s.hornoActivoId)
  const ultimoVia = useHornoStore((s) => hornoId ? s.ultimoVia[hornoId] ?? null : null)
  const ultimoAt = useHornoStore((s) => hornoId ? s.ultimoRespuestaAt[hornoId] ?? 0 : 0)
  const setEstado = useHornoStore((s) => s.setEstado)
  const historialTemp = useHornoStore((s) => s.historialTemp)
  const puntosTeoricos = useHornoStore((s) => s.puntosTeoricos)
  const setCurvaTeorica = useHornoStore((s) => s.setCurvaTeorica)
  const clearCurvaTeorica = useHornoStore((s) => s.clearCurvaTeorica)
  const resetHistorial = useHornoStore((s) => s.resetHistorial)
  const marcarContinuar = useHornoStore((s) => s.marcarContinuar)
  const registrarRespuesta = useHornoStore((s) => s.registrarRespuesta)
  const loadCurvaFromStorage = useHornoStore((s) => s.loadCurvaFromStorage)
  const setHorno = useHornoStore((s) => s.setHorno)
  const tInicio = useHornoStore((s) => s.tInicio)
  // Mismo origen que usa el gráfico: tInicio puede quedar null durante la teórica provisional
  const tEje = puntosTeoricos[0]?.t ?? tInicio
  const ultimoYMax = useHornoStore((s) => s.ultimoYMax)
  const snapshot = useHornoStore((s) => s.snapshot)
  const programaActivo = useHornoStore((s) => s.programaActivo)
  const programas = useHornoStore((s) => s.programas)
  // Solo para dibujar: el firmware sella los puntos en minutos enteros
  const puntosGrafico = useMemo(() => espaciarMismoMinuto(historialTemp), [historialTemp])

  const estadoPrevioRef      = useRef<string | null>(null)
  const corteLuzCooldownRef  = useRef(0)
  const prevCorteLuzRef      = useRef(false)
  const continuarRetryRef    = useRef<ReturnType<typeof setTimeout> | null>(null)
  const continuarRetriesRef  = useRef(0)
  const rampaRapidaShownRef  = useRef(false)
  const termocuplaShownRef   = useRef(false)
  const confirmarTermocuplaShownRef = useRef(false)
  const termocuplaEsperarRef = useRef(false)
  const toastIdRef           = useRef(0)
  const mountTimeRef         = useRef(Date.now())
  const lastHttpFallbackRef  = useRef(0)
  // >0 mientras corre resincronizarCurvaReal: frena los polls incrementales de /curva
  const resyncEnCursoRef     = useRef(0)
  // Generación del resync con reintentos: subirla cancela el que esté esperando
  const resyncGenRef         = useRef(0)
  // Generación del resync que todavía no logró bajar la curva (también frena los polls mientras espera)
  const resyncPendienteRef   = useRef<number | null>(null)
  const montadoRef           = useRef(true)
  // Poll incremental de /curva: un solo pedido en vuelo y espera creciente ante errores
  const pollCurvaRef         = useRef({ hornoId: '', enVuelo: false, proximo: 0, fallos: 0 })
  const fallosFinalRef       = useRef(0)
  type CurvaMetaPaso = { v: number; t: number; d: number }
  type CurvaMetaPayload = { nombre: string; idx: number; tempInicio?: number; pasos: CurvaMetaPaso[] }
  const curvaMetaRef = useRef<CurvaMetaPayload | null>(null)
  // tempInicio capturado antes del clearCurvaTeorica() de la reapertura con proceso activo
  const tempInicioPreviaRef = useRef<{ hornoId: string; temp: number } | null>(null)

  const [xAhora, setXAhora] = useState<number | undefined>(undefined)
  const [, setTick] = useState(0)
  const [modalCorteLuz, setModalCorteLuz]       = useState(false)
  const [modalRampaRapida, setModalRampaRapida] = useState(false)
  const [modalTermocupla, setModalTermocupla]   = useState(false)
  const [modalConfirmarTermocupla, setModalConfirmarTermocupla] = useState(false)
  const [modalNtfy, setModalNtfy]               = useState(false)
  const [exportando, setExportando]             = useState(false)
  // Bajada de los datos finales de la curva: 'bajando', 'falta' (falló, se reintenta) o null
  const curvaFinal = useHornoStore((s) => hornoId ? s.curvaFinal[hornoId] ?? null : null)
  const [resguardando, setResguardando] = useState(false)
  const [toasts, setToasts] = useState<{ id: number; msg: string; tipo: 'info' | 'warn' | 'error' }[]>([])
  // LWT del firmware (topic /online). Sin dato (firmware viejo) = null = no se muestra nada.
  const onlineMQTT = useHornoStore((s) => hornoId ? s.onlineMQTT[hornoId] ?? null : null)
  const setOnlineMQTT = useHornoStore((s) => s.setOnlineMQTT)
  const mqttConectado = useHornoStore((s) => s.mqttConectado)
  const [offlineSostenido, setOfflineSostenido] = useState(false)
  const offlineAvisadoRef = useRef(false)

  useEffect(() => {
    if (!horno) return
    const id = horno.hornoId
    if (pollCurvaRef.current.hornoId !== id) pollCurvaRef.current = { hornoId: id, enVuelo: false, proximo: 0, fallos: 0 }
    const unsub = suscribirEstado(id, (data) => {
      setEstado(data)
      registrarRespuesta(id, 'mqtt')
      if (!esProcesoActivo(data.estado) || resyncEnCursoRef.current > 0) return
      // Primer mensaje en proceso: el efecto de estado todavía no decidió si hay que resincronizar
      if (!esProcesoActivo(estadoPrevioRef.current)) return
      if (resyncPendienteRef.current !== null && resyncPendienteRef.current === resyncGenRef.current) return
      const poll = pollCurvaRef.current
      const ahora = Date.now()
      if (poll.enVuelo || ahora < poll.proximo) return
      poll.enVuelo = true
      poll.proximo = ahora + 5000
      const desde = useHornoStore.getState().curvaDesdeMap[id] ?? 0
      getCurva(id, desde)
        .then(resp => {
          poll.fallos = 0
          useHornoStore.getState().aplicarCurvaFirmware(id, resp)
        })
        .catch(e => {
          poll.fallos++
          poll.proximo = Date.now() + esperaReintento(poll.fallos)
          console.error('[CURVA_INCREMENTAL]', e)
        })
        .finally(() => { poll.enVuelo = false })
    })
    return unsub
  }, [horno, setEstado, registrarRespuesta])

  useEffect(() => {
    loadCurvaFromStorage()
  }, [loadCurvaFromStorage])

  useEffect(() => {
    montadoRef.current = true
    return () => { montadoRef.current = false }
  }, [])

  // Cambio de horno: el resync que esté reintentando era del anterior
  const hornoResyncRef = useRef(hornoId)
  useEffect(() => {
    if (hornoResyncRef.current === hornoId) return
    hornoResyncRef.current = hornoId
    resyncGenRef.current++
    fallosFinalRef.current = 0
  }, [hornoId])

  // Datos finales que no se pudieron bajar: reintento automático con espera creciente
  useEffect(() => {
    if (!hornoId) return
    if (curvaFinal === null) { fallosFinalRef.current = 0; return }
    if (curvaFinal !== 'falta' || esProcesoActivo(estado?.estado) || estado?.corteLuz) return
    fallosFinalRef.current++
    const timer = setTimeout(() => { asegurarCurvaFinal(hornoId) }, esperaReintento(fallosFinalRef.current))
    return () => clearTimeout(timer)
  }, [hornoId, curvaFinal, estado?.estado, estado?.corteLuz])

  // Mostrar instrucciones ntfy la primera vez que se abre con este horno
  useEffect(() => {
    if (!horno?.hornoId) return
    const key = `@ceramientas_ntfy_shown_${horno.hornoId}`
    if (!localStorage.getItem(key)) setModalNtfy(true)
  }, [horno?.hornoId])

  // curvaMeta: mensaje retenido del firmware con pasos RAM reales del programa activo
  useEffect(() => {
    if (!horno?.hornoId) return
    const unsub = suscribirCurvaMeta(horno.hornoId, (raw) => {
      if (!raw) { curvaMetaRef.current = null; return }
      try {
        curvaMetaRef.current = JSON.parse(raw) as CurvaMetaPayload
        console.log('[CURVA_META] recibido:', curvaMetaRef.current.nombre, 'idx:', curvaMetaRef.current.idx)
      } catch (e) { console.error('[CURVA_META] parse error', e) }
    })
    return unsub
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [horno?.hornoId])

  useEffect(() => {
    if (!horno?.hornoId || !pass) return
    refreshIPCache(horno.hornoId)
    getConfig(horno.hornoId)
      .then(cfg => {
        setHorno(
          { ...horno, potencia: cfg.potencia, nombre: cfg.nombre ?? horno.nombre },
          pass
        )
      })
      .catch(e => console.error('[getConfig]', e))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [horno?.hornoId, pass])

  // Hora del equipo: si /eventos informa que no tiene hora válida (sin internet ni NTP), se le
  // manda la del celular para que los eventos queden con fecha. Con NTP el firmware la ignora.
  useEffect(() => {
    if (!horno?.hornoId || !pass) return
    const hid = horno.hornoId
    let cancelado = false
    // Diferido 30 s: no competir con la descarga de la curva al abrir (requests MQTT serializados)
    const timer = setTimeout(() => {
      if (cancelado) return
      getEventos(hid, 0)
        .then(r => { if (!cancelado && !r.hora_valida) return postHora(hid, Math.floor(Date.now() / 1000)) })
        .catch(() => { /* firmware sin /eventos o sin respuesta: nada que sincronizar */ })
    }, 30000)
    return () => { cancelado = true; clearTimeout(timer) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [horno?.hornoId, pass])

  const fetchEstadoFresco = useCallback((hid: string) => {
    getEstado(hid)
      .then((data: any) => {
        setEstado({
          temperatura: data.t ?? data.temperatura ?? 0,
          tempObj: data.to ?? data.tempObj ?? 0,
          etapa: data.ea ?? data.etapa ?? 1,
          etapaTotal: data.et ?? data.etapaTotal ?? 1,
          horas: data.h ?? data.horas ?? 0,
          minutos: data.m ?? data.minutos ?? 0,
          restanteMeseta: data.mr ?? data.minutosRestantesMeseta ?? null,
          rele: data.r ?? data.rele ?? false,
          rampaLenta: data.rl ?? data.rampaLenta ?? false,
          rampaLentaSilenciada: data.rls ?? data.rampaLentaSilenciada,
          programadoInicio: data.pi ?? data.programadoInicio,
          programadoIdx: data.pp ?? data.programadoIdx,
          rampaRapida: data.rr ?? data.rampaRapida ?? false,
          corteLuz: data.cl ?? data.corteLuz ?? false,
          termocuplaAbierta: data.tc ?? data.termocuplaAbierta ?? false,
          termocuplaConfirmada: data.tcc ?? data.termocuplaConfirmada ?? false,
          estado: data.e ?? data.estado ?? 'idle',
          zonas: data.zonas ?? undefined,
        })
      })
      .catch(e => console.error('[fetchEstadoFresco]', e))
  }, [setEstado])

  useEffect(() => {
    if (!horno?.hornoId) return
    fetchEstadoFresco(horno.hornoId)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [horno?.hornoId])

  // Reconexión al volver la pestaña a foreground. Mobile suspende el
  // WebSocket de MQTT en background (pantalla bloqueada, app atrás) y no
  // siempre se recupera solo — nada en la app lo forzaba hasta ahora.
  useEffect(() => {
    if (!horno?.hornoId) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      fetchEstadoFresco(horno.hornoId)
      if (!estaConectado()) {
        detenerMQTT()
        iniciarMQTT()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [horno?.hornoId, fetchEstadoFresco])

  useEffect(() => {
    const estadoActual = estado?.estado
    const activo = estadoActual === 'ejecutando' || estadoActual === 'rampa' || estadoActual === 'meseta'
    if (!tEje || !activo) {
      setXAhora(undefined)
      return
    }
    const actualizar = () => {
      const min = (Date.now() - tEje) / 60000
      setXAhora(min)
    }
    actualizar()
    const id = setInterval(actualizar, 5000)
    return () => clearInterval(id)
  }, [tEje, estado?.estado])

  // Tick para re-renderizar LEDs + fallback HTTP cuando MQTT lleva >60s sin entregar.
  // Chrome en Android puede "congelar" el WebSocket sin cerrarlo: el cliente MQTT
  // sigue reportando conectado pero los mensajes dejan de llegar.
  useEffect(() => {
    if (!horno?.hornoId) return
    const hornoId = horno.hornoId
    mountTimeRef.current = Date.now()
    lastHttpFallbackRef.current = 0
    const id = setInterval(() => {
      setTick(n => n + 1)
      // Reconecta MQTT si no llega el estado del horno, aunque HTTP esté respondiendo (LED "Local")
      vigilarEstadoMQTT(hornoId)
      const now = Date.now()
      const { ultimoVia: vias, ultimoRespuestaAt } = useHornoStore.getState()
      const ultimaRespuesta = ultimoRespuestaAt[hornoId] ?? 0
      // Si nunca hubo respuesta en esta sesión, contar desde el mount
      const ref = ultimaRespuesta > 0 ? ultimaRespuesta : mountTimeRef.current
      // Con MQTT se esperan 60 s de silencio. Si lo último llegó por HTTP se pide cada 20 s:
      // la ventana "Local" dura 30 s y esperando 60 el LED alternaba Local/Offline.
      const tocaPedir = vias[hornoId] === 'http' || now - ref > 60_000
      if (tocaPedir && now - lastHttpFallbackRef.current >= 20_000) {
        lastHttpFallbackRef.current = now
        fetchEstadoFresco(hornoId)
      }
    }, 2000)
    return () => clearInterval(id)
  }, [horno?.hornoId, fetchEstadoFresco])

  const mostrarToast = useCallback((msg: string, tipo: 'info' | 'warn' | 'error' = 'info') => {
    const id = ++toastIdRef.current
    setToasts(prev => [...prev, { id, msg, tipo }])
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 5000)
  }, [])

  // El fin se informa con la curva ya completada; si no se pudo bajar en 45 s, se dice
  const informarFin = useCallback(async (hid: string, texto: string) => {
    const resuelto = () => {
      const s = useHornoStore.getState()
      const snap = s.snapshots[hid]
      return snap?.terminada === true || snap?.finalPerdido === true || s.curvaFinal[hid] === 'falta'
    }
    if (!resuelto()) {
      await new Promise<void>(resolve => {
        const fin = () => { clearTimeout(timer); unsub(); resolve() }
        const timer = setTimeout(fin, 45_000)
        const unsub = useHornoStore.subscribe(() => { if (resuelto()) fin() })
      })
    }
    if (useHornoStore.getState().snapshots[hid]?.terminada === true) mostrarToast(texto, 'info')
    else mostrarToast(`${texto}. Faltan datos finales de la curva.`, 'warn')
  }, [mostrarToast])

  // Corte de luz detectado por campo cl del estado
  useEffect(() => {
    if (!estado?.corteLuz) {
      // Otro dispositivo ya resolvió el corte — cerrar modal si estaba abierto
      setModalCorteLuz(false)
      return
    }
    const now = Date.now()
    if (now - corteLuzCooldownRef.current < 30000) return
    corteLuzCooldownRef.current = now
    setModalCorteLuz(true)
    // Marca para que la transición idle→activo sepa que viene de un corte de luz
    prevCorteLuzRef.current = true
  }, [estado?.corteLuz])

  // Limpieza del timer de retry al desmontar
  useEffect(() => {
    return () => {
      if (continuarRetryRef.current) clearTimeout(continuarRetryRef.current)
    }
  }, [])

  // Rampa rápida detectada por campo rr del estado
  useEffect(() => {
    if (!estado?.rampaRapida) { rampaRapidaShownRef.current = false; return }
    if (rampaRapidaShownRef.current) return
    rampaRapidaShownRef.current = true
    setModalRampaRapida(true)
  }, [estado?.rampaRapida])

  // Termocupla abierta detectada por campo tc del estado
  useEffect(() => {
    if (!estado?.termocuplaAbierta) { termocuplaShownRef.current = false; termocuplaEsperarRef.current = false; return }
    if (termocuplaShownRef.current) return
    termocuplaShownRef.current = true
    setModalTermocupla(true)
  }, [estado?.termocuplaAbierta])

  // Modal de confirmación — solo aparece después de que el usuario elige
  // "Esperar" en el modal de termocupla abierta (termocuplaEsperarRef).
  // No se guía por el estado modalTermocupla porque ambos efectos corren
  // en el mismo commit cuando la falla arranca — leer modalTermocupla acá
  // ve el valor viejo (false) y abre los dos modales juntos.
  useEffect(() => {
    if (!estado?.termocuplaAbierta || estado?.termocuplaConfirmada) {
      confirmarTermocuplaShownRef.current = false
      setModalConfirmarTermocupla(false)
      return
    }
    if (!termocuplaEsperarRef.current) return
    if (confirmarTermocuplaShownRef.current) return
    confirmarTermocuplaShownRef.current = true
    setModalConfirmarTermocupla(true)
  }, [estado?.termocuplaAbierta, estado?.termocuplaConfirmada, modalTermocupla])

  // LWT: suscripción al topic /online del horno activo (se resuscribe sola al reconectar MQTT)
  useEffect(() => {
    if (!horno?.hornoId) return
    const id = horno.hornoId
    return suscribirOnline(id, (valor) => setOnlineMQTT(id, valor))
  }, [horno?.hornoId, setOnlineMQTT])

  // Offline continuo > 20 s (tick de 5 s) con la app misma conectada a MQTT: banner + un único toast.
  // Si la app perdió MQTT el retenido puede ser viejo, así que no se avisa. No toca el LED ni estado/curva.
  useEffect(() => {
    const nombre = horno?.nombre ?? 'Horno'
    if (onlineMQTT?.estado !== 'offline') {
      setOfflineSostenido(false)
      if (offlineAvisadoRef.current) {
        offlineAvisadoRef.current = false
        if (onlineMQTT?.estado === 'online') mostrarToast(`${nombre}: Horno volvió a conectar`, 'info')
      }
      return
    }
    const desde = onlineMQTT.desde
    const chequear = () => {
      const sostenido = Date.now() - desde > 20_000
      setOfflineSostenido(sostenido)
      if (sostenido && mqttConectado && !offlineAvisadoRef.current) {
        offlineAvisadoRef.current = true
        mostrarToast(`${nombre}: el horno perdió conexión`, 'error')
      }
    }
    chequear()
    const timer = setInterval(chequear, 5000)
    return () => clearInterval(timer)
  }, [onlineMQTT?.estado, onlineMQTT?.desde, mqttConectado, horno?.nombre, mostrarToast])

  // Notificaciones tipadas del firmware via topic /notif
  useEffect(() => {
    if (!horno) return
    const unsub = suscribirNotif(horno.hornoId, (notif) => {
      const now = Date.now()
      if (notif.tipo === 'corte_luz') {
        if (now - corteLuzCooldownRef.current < 30000) return
        corteLuzCooldownRef.current = now
        // Modal solo si el firmware espera decisión (cl). Con auto-reanudar no hay nada que decidir.
        if (useHornoStore.getState().estados[horno.hornoId]?.corteLuz) setModalCorteLuz(true)
        else mostrarToast(`${horno.nombre}: ${notif.msg?.replace(/([+-]?\d+)C\b/g, '$1°C') ?? 'corte de luz detectado — reanudación automática'}`, 'warn')
      } else if (notif.tipo === 'rampa_rapida') {
        if (rampaRapidaShownRef.current) return
        rampaRapidaShownRef.current = true
        setModalRampaRapida(true)
      } else if (notif.tipo === 'termocupla') {
        if (termocuplaShownRef.current) return
        termocuplaShownRef.current = true
        setModalTermocupla(true)
      } else if (notif.tipo === 'etapa') {
        const msg = notif.msg?.replace(/(\d+)C$/, '$1°C') ?? 'Nueva etapa iniciada'
        mostrarToast(`${horno.nombre}: ${msg}`, 'info')
      } else if (notif.tipo === 'meseta') {
        const msg = notif.msg?.replace(/(\d+)C\b/, '$1°C') ?? 'Meseta alcanzada'
        mostrarToast(`${horno.nombre}: ${msg}`, 'info')
      } else if (notif.tipo === 'fin') {
        informarFin(horno.hornoId, `${horno.nombre}: ${notif.msg ?? 'Horneado finalizado'}`)
      } else if (notif.tipo === 'alarma_critica') {
        mostrarToast(`${horno.nombre}: ${notif.msg ?? '¡ALARMA! Temperatura máxima superada'}`, 'error')
      } else if (notif.tipo === 'alarma_sensor') {
        mostrarToast(`${horno.nombre}: ${notif.msg ?? 'Sensor de temperatura con falla'}`, 'error')
      } else if (notif.tipo === 'alarma_exceso') {
        mostrarToast(`${horno.nombre}: ${notif.msg ?? 'Exceso de temperatura final'}`, 'warn')
      } else if (notif.tipo === 'rampa_lenta') {
        mostrarToast(`${horno.nombre}: ${notif.msg ?? 'La rampa progresa muy lentamente'}`, 'warn')
      } else if (notif.tipo === 'programado_ok') {
        mostrarToast(`${horno.nombre}: ${notif.msg ?? 'Arrancó la horneada programada'}`, 'info')
      } else if (notif.tipo === 'programado_fallo') {
        mostrarToast(`${horno.nombre}: No arrancó la horneada programada. ${notif.msg ?? ''}`, 'error')
      }
    })
    return unsub
  }, [horno, mostrarToast, informarFin])

  async function enviarCmd(cmd: string) {
    if (!horno) return
    const mqttOk = publicarComando(horno.hornoId, cmd)
    if (!mqttOk) {
      try { await postComando(horno.hornoId, cmd) } catch { /* sin conexión */ }
    }
  }

  // Inicio programado: cancelar la agenda del equipo
  async function cancelarProgramado() {
    if (!horno) return
    if (!confirm('¿Cancelar el inicio programado?')) return
    feedbackBoton()
    try {
      await deleteProgramado(horno.hornoId)
      const actual = useHornoStore.getState().estados[horno.hornoId]
      if (actual) setEstado({ ...actual, programadoInicio: 0, programadoIdx: -1 })
    } catch (e) {
      mostrarToast(mensajeErrorProgramado(e instanceof Error ? e.message : 'Error cancelando'), 'error')
    }
  }

  // Inicio programado: arrancar ya el programa agendado (el equipo cancela la agenda solo)
  async function arrancarProgramadoYa(idx: number, nombre: string) {
    if (!horno) return
    if (!confirm(`¿Arrancar ahora ${nombre}?`)) return
    const st = useHornoStore.getState()
    const conexion = calcularEstadoConexion(st.ultimoVia[horno.hornoId] ?? null, st.ultimoRespuestaAt[horno.hornoId] ?? 0)
    if (conexion === 'offline' && !confirm('Sin respuesta reciente del horno. ¿Enviar igual?')) return
    setResguardando(true)
    try {
      if (!(await resguardarCurvaAnterior(horno.hornoId))) return
    } finally {
      setResguardando(false)
    }
    // La bajada puede tardar: el horno pudo arrancar mientras tanto
    if (esProgramaActivo(useHornoStore.getState().estados[horno.hornoId]?.estado)) return
    localStorage.setItem(STORAGE_KEYS.ULTIMO_PROG(horno.hornoId), String(idx))
    feedbackBoton()
    await enviarCmd(`ejecutar:${idx}`)
  }

  function cancelarRetryContinuar() {
    if (continuarRetryRef.current) { clearTimeout(continuarRetryRef.current); continuarRetryRef.current = null }
    continuarRetriesRef.current = 0
  }

  function agendarRetryContinuar() {
    if (continuarRetriesRef.current >= 3) return
    continuarRetryRef.current = setTimeout(async () => {
      continuarRetryRef.current = null
      const estActual = useHornoStore.getState().estados[horno?.hornoId ?? '']?.estado ?? null
      if (esProcesoActivo(estActual)) return  // ya está corriendo
      continuarRetriesRef.current++
      await enviarCmd('continuar')
      agendarRetryContinuar()
    }, 8000)
  }

  async function parar() {
    if (!horno) return
    if (!confirm('¿Parar horneado?')) return
    feedbackBoton()
    const mqttOk = publicarComando(horno.hornoId, 'detener')
    if (!mqttOk) {
      try {
        await postComando(horno.hornoId, 'detener')
      } catch (e) {
        alert('Error enviando comando')
      }
    }
  }

  // Antes de armar el archivo se completa la curva con la RAM del controlador y se piden los
  // eventos (tope 5 s cada uno); sin respuesta se exporta con los datos locales.
  // Snapshot 'directa' (p. ej. tras resetear la app): intentar recuperar el programa desde el
  // historial del equipo; si no hay coincidencia, curva libre.
  async function exportar() {
    if (!snapshot || !horno) return
    setExportando(true)
    try {
      let snap = snapshot
      let extra: ExtraExport | undefined
      try {
        const prep = await prepararExportacion(horno.hornoId, snapshot)
        snap = prep.snap
        extra = prep.extra
        if (extra.sinCompletar) mostrarToast('No se pudo completar la curva desde el horno. El archivo puede estar incompleto.', 'warn')
      } catch (e) {
        console.error('[EXPORTAR] preparación falló, se exporta con datos locales', e)
        mostrarToast('No se pudo completar la curva desde el horno. El archivo puede estar incompleto.', 'warn')
      }
      if (snap.modo === 'programa') { exportarInformeHorneada(snap, extra); return }
      const r = await resolverProgramaDesdeHistorial(horno.hornoId, snap)
      if (r) exportarInformeHorneada(r, extra)
      else exportarCurvaHorno(snap, extra)
    } finally {
      setExportando(false)
    }
  }

  // Un intento de bajar la curva entera y fusionarla. ok = false: hay que reintentar.
  // primerTemp = temperatura del primer punto, null si el equipo no tiene puntos.
  async function resincronizarCurvaReal(
    hornoId: string,
    tAncla: number,
    vigente: () => boolean = () => true,
  ): Promise<{ ok: boolean; primerTemp: number | null }> {
    resyncEnCursoRef.current++
    try {
      // Paginado compartido con la exportación (hornoService.paginarCurvaCompleta)
      const { epoch: epochBuffer, t0: t0Buffer, f: fPrimera, desde, pts: todos, parcial } = await paginarCurvaCompleta(hornoId)
      if (!vigente()) return { ok: false, primerTemp: null }
      if (todos.length) {
        // Reanudación: el equipo re-basó su reloj → corregir ancla, historial y teórica antes del merge
        const respAncla = { epoch: epochBuffer, t0: t0Buffer }
        // Firmware sin t0: tras un corte, epoch es el arranque original pero el reloj del
        // equipo (horas/minutos y m de /curva) quedó rearmado. Si tAncla (ahora − tiempo del
        // equipo) se aleja de epoch, usarlo como t0 sintético. curvaEpochMap sigue con epoch real.
        const t0Valido = t0Buffer !== undefined && t0Buffer > 1700000000
        const activo = esProcesoActivo(useHornoStore.getState().estados[hornoId]?.estado ?? null)
        if (!t0Valido && epochBuffer > 1700000000 && activo
            && Math.abs(epochBuffer * 1000 - tAncla) > UMBRAL_REBASE_MS) {
          respAncla.t0 = Math.round(tAncla / 1000)
        }
        // Bajada cortada que no llega hasta lo ya guardado: aplicarla dejaría menos datos que ahora
        if (parcial) {
          const st = useHornoStore.getState()
          const local = st.curvaEpochMap[hornoId] === epochBuffer ? (st.historialTemps[hornoId] ?? []) : []
          const hastaT = (anclaCurva(respAncla) ?? tAncla) + todos[todos.length - 1].m * 60000
          if (local.length > 0 && local[local.length - 1].t > hastaT) return { ok: false, primerTemp: null }
        }
        useHornoStore.getState().rebasarCurva(hornoId, respAncla, todos[0].m)
        const anclaReal = anclaCurva(respAncla) ?? tAncla
        useHornoStore.getState().reemplazarCurvaCompleta(hornoId, epochBuffer, desde, anclaReal, todos, fPrimera)
        return { ok: true, primerTemp: todos[0].t }
      }
      return { ok: true, primerTemp: null }
    } catch (e) {
      console.error('[CURVA_RESYNC] error', e)
      return { ok: false, primerTemp: null }
    } finally {
      resyncEnCursoRef.current--
    }
  }

  // Resync al abrir con proceso activo: reintenta a los 5, 10, 20, 40 y 60 s hasta lograrlo.
  // null = cancelado (terminó la horneada, arrancó otra, cambió el horno o se salió de la pantalla).
  async function resincronizarConReintento(
    hornoId: string,
    tAncla: number,
    alFallar?: () => void,
  ): Promise<{ primerTemp: number | null } | null> {
    const gen = ++resyncGenRef.current
    const vigente = () => gen === resyncGenRef.current && montadoRef.current
      && useHornoStore.getState().hornoActivoId === hornoId
    resyncPendienteRef.current = gen
    try {
      for (let fallos = 1; ; fallos++) {
        const r = await resincronizarCurvaReal(hornoId, tAncla, vigente)
        if (!vigente()) return null
        if (r.ok) return { primerTemp: r.primerTemp }
        alFallar?.()
        await new Promise(resolve => setTimeout(resolve, esperaReintento(fallos)))
        if (!vigente()) return null
      }
    } finally {
      if (resyncPendienteRef.current === gen) resyncPendienteRef.current = null
    }
  }

  async function calcularYGuardarCurva(esNuevo: boolean, keepHistorial = false) {
    if (!horno?.hornoId || !estado) return
    const hornoId     = horno.hornoId
    const tCapture    = Date.now()
    const tempCapture = estado.temperatura
    let etapaTotal    = estado.etapaTotal
    let etapa         = estado.etapa
    let tempObj       = estado.tempObj
    // Reapertura: el resync queda reservado desde ya, para que el poll incremental no se cuele
    // durante las esperas previas (tempObj, curvaMeta)
    const genReservada = esNuevo ? null : ++resyncGenRef.current
    if (genReservada !== null) resyncPendienteRef.current = genReservada

    if (tempObj <= 0) {
      await new Promise(resolve => setTimeout(resolve, 2500))
      const fresco = useHornoStore.getState().estado
      if (fresco) tempObj = fresco.tempObj
    }

    // Ancla: temperatura/tiempo real de arranque. Nueva horneada = ahora mismo.
    // Reconexión sin ancla previa = primer punto real que tenga el firmware
    // guardado (ya no se adivina con 20°C fijo).
    let tempAncla = tempCapture
    let tAncla = tCapture
    let yaHayAncla = false

    // Corte de luz → "continuar": recuperar ancla ORIGINAL (T_start, tempInicio)
    // antes de llamar clearCurvaTeorica() que la nullea.
    // La transición activo→idle (reboot del firmware) no limpia el store (fix previo),
    // así que tIniciosMap todavía tiene el T_start y tempIniciosMap el tempInicio real.
    // Fallback: primer punto del historial preservado, que siempre es {T_start, tempInicio}.
    if (esNuevo && keepHistorial) {
      const s = useHornoStore.getState()
      const tPrevio   = s.tIniciosMap[hornoId]
      const tempPrevio = s.tempIniciosMap[hornoId]
      if (tPrevio != null && tempPrevio != null) {
        tAncla    = tPrevio
        tempAncla = tempPrevio
      } else {
        const histPrevio = s.historialTemps[hornoId] ?? []
        if (histPrevio.length > 0) {
          tAncla    = histPrevio[0].t
          tempAncla = histPrevio[0].temp
        }
      }
    }

    // Si el firmware publicó curvaMeta, usar los pasos RAM reales directamente
    // (incluye tempFinal modificado por el usuario antes de arrancar).
    const aplicarDesdeMetaSiDisponible = (): boolean => {
      const meta = curvaMetaRef.current
      if (!meta) return false
      const ultimoPaso = meta.pasos[meta.pasos.length - 1]
      const prog: Programa = {
        nombre: meta.nombre,
        tipo: meta.idx,
        tempFinal: ultimoPaso ? ultimoPaso.t : undefined,
        pasos: meta.pasos.map(p => ({ velocidad: p.v, temperatura: p.t, tiempo: p.d }))
      }
      const puntos = calcularCurvaPrograma(prog.pasos, tempAncla, tAncla)
      setCurvaTeorica(prog, puntos, tAncla, tempAncla)
      return true
    }

    let provisionalAplicada = false

    if (!esNuevo) {
      const s = useHornoStore.getState()
      const anclaCacheada = (s.puntosTeoricosMap[hornoId]?.length ?? 0) > 1
        && s.tIniciosMap[hornoId] != null && s.tempIniciosMap[hornoId] != null
      const epochPrevio = s.curvaEpochMap[hornoId] ?? null
      const procesoMs = ((estado.horas ?? 0) * 60 + (estado.minutos ?? 0)) * 60000
      tAncla = tCapture - procesoMs
      // Teórica provisional: curvaMeta es retained y ya trae nombre, pasos y tempInicio.
      // Mostrarla antes del resync (pedidos /curva en serie por MQTT, lento) con el ancla
      // heurística; al terminar el resync se vuelve a aplicar con el ancla real.
      const aplicarProvisional = () => {
        const metaProv = curvaMetaRef.current
        if (provisionalAplicada || !metaProv || typeof metaProv.tempInicio !== 'number'
            || useHornoStore.getState().hornoActivoId !== hornoId) return
        const previo = useHornoStore.getState()
        const tInicioMapPrevio = previo.tIniciosMap[hornoId] ?? null
        const histVacio = (previo.historialTemps[hornoId] ?? []).length === 0
        tempAncla = metaProv.tempInicio
        provisionalAplicada = aplicarDesdeMetaSiDisponible()
        // setCurvaTeorica deja el ancla heurística en tIniciosMap y siembra un punto de
        // origen si no había historial: deshacer ambos para que el resync (re-base y merge
        // de microcorte) vea lo mismo que sin provisional. El gráfico usa tInicio/puntosTeoricos.
        useHornoStore.setState(st => ({
          tIniciosMap: { ...st.tIniciosMap, [hornoId]: tInicioMapPrevio },
          ...(histVacio
            ? { historialTemps: { ...st.historialTemps, [hornoId]: [] }, historialTemp: [] }
            : {}),
        }))
      }
      for (let i = 0; i < 4 && curvaMetaRef.current === null; i++) {
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      aplicarProvisional()
      if (genReservada !== resyncGenRef.current) return  // terminó o cambió de horno durante la espera
      // Se consume antes del resync, que puede tardar minutos o cancelarse
      const tempPrevia = tempInicioPreviaRef.current
      tempInicioPreviaRef.current = null
      // Mientras falla se reintenta; si curvaMeta llega tarde, la provisional se aplica ahí
      const resync = await resincronizarConReintento(hornoId, tAncla, aplicarProvisional)
      if (resync === null) return
      const primerTemp = resync.primerTemp
      // El resync pudo tardar: etapa y objetivo para el match del programa, los de ahora
      const frescoResync = useHornoStore.getState().estado
      if (frescoResync && frescoResync.tempObj > 0) {
        etapaTotal = frescoResync.etapaTotal
        etapa = frescoResync.etapa
        tempObj = frescoResync.tempObj
      }
      const epochNuevo = useHornoStore.getState().curvaEpochMap[hornoId] ?? null
      // tempInicio guardado antes del resync: vale si el epoch no cambió (misma horneada),
      // aunque el re-base haya invalidado el ancla de tiempo.
      // En reapertura en frío el map ya fue nulleado por clearCurvaTeorica(): usar la captura.
      const tempMismaHorneada =
        (epochPrevio !== null && epochPrevio === epochNuevo)
          ? (s.tempIniciosMap[hornoId] ??
            (tempPrevia?.hornoId === hornoId ? tempPrevia.temp : null)) : null
      // `s` es anterior al resync: si el equipo re-basó su reloj, el ancla cacheada ya no vale.
      const anclaPrevia = s.tIniciosMap[hornoId]
      const anclaPost = useHornoStore.getState().tIniciosMap[hornoId]
      const huboRebase = anclaPrevia != null && anclaPost != null
        && Math.abs(anclaPost - anclaPrevia) > UMBRAL_REBASE_MS
      // Ancla cacheada solo vale si el epoch del buffer coincide — mismo
      // arranque de horno, no una horneada vieja pisando la nueva.
      const mismaHorneada = anclaCacheada && primerTemp !== null
        && epochPrevio !== null && epochPrevio === epochNuevo && !huboRebase
      if (mismaHorneada) {
        yaHayAncla = true
        tAncla = s.tIniciosMap[hornoId]!
        tempAncla = s.tempIniciosMap[hornoId]!
      } else if (primerTemp !== null) {
        // Preferir curvaMeta.tempInicio (temperatura al arranque real de la horneada,
        // persistida en NVS por el firmware) sobre primerTemp (primer punto del buffer
        // actual, que puede ser post-reboot y no reflejar el inicio de la horneada).
        // Sin curvaMeta, el tempInicio previo de la misma horneada sigue siendo mejor
        // que primerTemp (tras un corte es la temperatura al reanudar, no la de arranque).
        // curvaMeta es retained y puede llegar después del estado: esperarlo hasta 1 s.
        for (let i = 0; i < 4 && curvaMetaRef.current === null; i++) {
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        const metaAncla = curvaMetaRef.current
        // Diagnóstico: mismo epoch (tempMismaHorneada no es null) y el tempInicio del firmware
        // se aparta del guardado. Solo log, la prioridad del ancla no cambia.
        if (tempMismaHorneada !== null && typeof metaAncla?.tempInicio === 'number'
            && Math.abs(metaAncla.tempInicio - tempMismaHorneada) > 15) {
          console.warn('[ANCLA_DIVERGE]', 'curvaMeta.tempInicio', metaAncla.tempInicio,
            'guardado', tempMismaHorneada, 'epoch', epochNuevo)
        }
        tempAncla = metaAncla?.tempInicio ?? tempMismaHorneada ?? primerTemp
        const anclaCorregida = useHornoStore.getState().tIniciosMap[hornoId]
        if (anclaCorregida != null) tAncla = anclaCorregida
      } else {
        // resincronizarCurvaReal sin datos: si curvaMeta tiene tempInicio, construir
        // ancla con tiempo heurístico — mejor que no mostrar curva teórica.
        const metaAncla = curvaMetaRef.current
        if (metaAncla?.tempInicio != null) {
          tempAncla = metaAncla.tempInicio
          const anclaCorregida = useHornoStore.getState().tIniciosMap[hornoId]
          if (anclaCorregida != null) tAncla = anclaCorregida
        } else {
          return
        }
      }
      // Con provisional aplicada no cortar acá: seguir para pisarla con el ancla cacheada.
      if (yaHayAncla && !provisionalAplicada) return
    }

    const aplicarCurva = (progs: typeof programas) => {
      const match = matchPrograma(progs, etapaTotal, etapa, tempObj)
      if (!match) return
      const puntos = calcularCurvaPrograma(match.pasos, tempAncla, tAncla)
      setCurvaTeorica(match, puntos, tAncla, tempAncla)
    }

    if (esNuevo) {
      resyncGenRef.current++  // cancela un resync de apertura que siga reintentando
      // keepHistorial=true: viene de "continuar" post corte de luz — preserva
      // el historial del teléfono para mostrar la curva pre-corte en el gráfico.
      if (!keepHistorial) resetHistorial()
      clearCurvaTeorica()
      useHornoStore.getState().limpiarSnapshot(hornoId)
      if (!keepHistorial) {
        // Un solo intento: si falla, sigue el poll incremental con su propia espera
        const { primerTemp: primerTempReal } = await resincronizarCurvaReal(hornoId, tAncla)
        if (primerTempReal !== null) {
          tempAncla = primerTempReal
          const anclaCorregida = useHornoStore.getState().tIniciosMap[hornoId]
          if (anclaCorregida != null) tAncla = anclaCorregida
        } else {
          // Sin puntos reales todavía: tempCapture es la temperatura mostrada al detectar el arranque y puede
          // diferir de la temperatura real de inicio del equipo (la teórica salía ~2 min tarde por arrancar
          // en ~27 °C en vez de ~30 °C). Con curvaMeta (retained, puede llegar después) se usa la del equipo.
          for (let i = 0; i < 4 && curvaMetaRef.current === null; i++) {
            await new Promise(resolve => setTimeout(resolve, 250))
          }
          const tempMeta = curvaMetaRef.current?.tempInicio
          if (typeof tempMeta === 'number' && Number.isFinite(tempMeta) && tempMeta >= 0 && tempMeta <= 1400) {
            tempAncla = tempMeta
          }
        }
      }
    }

    // Preferir curvaMeta: tiene los pasos RAM reales del firmware (tempFinal
    // modificado por usuario antes de arrancar, sin necesidad de fetch).
    if (aplicarDesdeMetaSiDisponible()) return

    // Fallback: buscar en programas locales / fetch al firmware
    // Si el último ejecutado fue un programa custom (idx ≥ 4), buscarlo
    // directamente sin mezclar con predefinidos (que podrían tener igual
    // cantidad de pasos y temperatura objetivo y generar un falso positivo).
    const idxStr = localStorage.getItem(STORAGE_KEYS.ULTIMO_PROG(hornoId))
    const idxExacto = idxStr !== null ? parseInt(idxStr, 10) : -1
    const esCustom = idxExacto >= 4

    if (esCustom) {
      const progLocal = programas[idxExacto]
      if (progLocal && matchPrograma([progLocal], etapaTotal, etapa, tempObj)) {
        aplicarCurva([progLocal])
      } else {
        try {
          const progs = await getProgramas(hornoId)
          const progFirmware = progs[idxExacto]
          if (progFirmware && matchPrograma([progFirmware], etapaTotal, etapa, tempObj)) {
            aplicarCurva([progFirmware])
          } else {
            aplicarCurva(progs)
          }
        } catch (e) {
          console.error('[CURVA_TEORICA] error', e)
        }
      }
    } else {
      aplicarCurva(programas)
      if (!matchPrograma(programas, etapaTotal, etapa, tempObj)) {
        try {
          const progs = await getProgramas(hornoId)
          aplicarCurva(progs)
        } catch (e) {
          console.error('[CURVA_TEORICA] error', e)
        }
      }
    }
  }

  useEffect(() => {
    const estadoActual = estado?.estado ?? null
    const prev = estadoPrevioRef.current

    const actualActivo   = esProcesoActivo(estadoActual)
    const prevEraActivo  = esProcesoActivo(prev)
    const actualPrograma = esProgramaActivo(estadoActual)
    const actualInactivo = estadoActual === 'idle' || estadoActual === 'finalizado' ||
      estadoActual === 'detenido_manualmente' || estadoActual === 'alarma_exceso' ||
      estadoActual === 'alarma_critica' || estadoActual === 'alarma_sensor' ||
      estadoActual === 'emergencia' || estadoActual === 'error'

    const iniciarSesionDirecta = () => {
      resyncGenRef.current++
      resetHistorial()
      clearCurvaTeorica()
      if (hornoId) useHornoStore.getState().limpiarSnapshot(hornoId)
    }

    if (prev === null && actualActivo) {
      const procesoMs = ((estado?.horas ?? 0) * 60 + (estado?.minutos ?? 0)) * 60000
      if (procesoMs === 0) {
        if (actualPrograma) calcularYGuardarCurva(true)
        else iniciarSesionDirecta()
      } else {
        // Limpiar curva vieja de localStorage antes del resync — evita mostrar la curva
        // de una sesión/programa anterior mientras se cargan los datos reales del firmware
        // Antes de limpiar: guardar el tempInicio previo, que el clear nullea.
        const tempPrevia = hornoId ? useHornoStore.getState().tempIniciosMap[hornoId] : null
        tempInicioPreviaRef.current = (hornoId && actualPrograma && tempPrevia != null)
          ? { hornoId, temp: tempPrevia } : null
        clearCurvaTeorica()
        if (hornoId) {
          const histActual = useHornoStore.getState().historialTemps[hornoId] ?? []
          if (histActual.length > 0) {
            // Con epoch Unix guardado decide el resync: mismo epoch conserva y traslada
            // (tras un corte el reloj del equipo quedó rearmado y procesoMs es menor que el
            // tiempo real), epoch distinto reemplaza todo. Sin epoch: borrar por antigüedad.
            let epochGuardado = useHornoStore.getState().curvaEpochMap[hornoId] ?? null
            if (epochGuardado === null) {
              try {
                const metaRaw = localStorage.getItem(STORAGE_KEYS.CURVA_META(hornoId))
                if (metaRaw) epochGuardado = (JSON.parse(metaRaw) as { epoch?: number }).epoch ?? null
              } catch { /* meta ilegible: sin epoch guardado */ }
            }
            const hayEpochUnix = epochGuardado !== null && epochGuardado > UNIX_MINIMO
            const cutoffT = Date.now() - procesoMs - 5 * 60000
            if (!hayEpochUnix && histActual[histActual.length - 1].t < cutoffT) resetHistorial()
          }
        }
        if (actualPrograma) {
          calcularYGuardarCurva(false)
        } else if (hornoId) {
          resincronizarConReintento(hornoId, Date.now() - procesoMs)
        }
      }
    } else if ((prev === 'idle' || prev === 'finalizado') && actualActivo) {
      // Cancelar retry de "continuar" — el horno ya arrancó
      if (continuarRetryRef.current) { clearTimeout(continuarRetryRef.current); continuarRetryRef.current = null }
      if (actualPrograma) {
        const eraCorteLuz = prevCorteLuzRef.current
        prevCorteLuzRef.current = false
        if (eraCorteLuz && hornoId) marcarContinuar(hornoId)
        calcularYGuardarCurva(true, eraCorteLuz)
      } else {
        iniciarSesionDirecta()
      }
    } else if (prevEraActivo && actualInactivo) {
      resyncGenRef.current++  // terminó: un resync de apertura pendiente ya no corresponde
      const esCorteLuzTransicion = prevCorteLuzRef.current
      if (hornoId && esCorteLuzTransicion) {
        // El firmware rebootó por corte de luz: NO limpiar historial ni ancla.
        // El usuario todavía no decidió si continúa o detiene. Los datos pre-corte
        // y el tInicio/tempInicio originales deben sobrevivir para que "continuar"
        // reconstruya la curva desde el principio del programa.
        useHornoStore.getState().flushHistorial()
      } else if (hornoId) {
        // Primero queda guardado lo que hay (sin marcar terminada); después se baja hasta el total
        clearCurvaTeorica()
        useHornoStore.getState().flushHistorial()
        asegurarCurvaFinal(hornoId)
      } else {
        clearCurvaTeorica()
        useHornoStore.getState().flushHistorial()
      }
    } else if (prev === null && actualInactivo) {
      if (hornoId) {
        const st = useHornoStore.getState()
        // Historial local sin snapshot: se arma el snapshot con lo que hay y se completa abajo
        if (!st.snapshots[hornoId] && (st.historialTemps[hornoId]?.length ?? 0) > 0) clearCurvaTeorica()
        // Horno inactivo (no activo ni con corte de luz esperando decisión): completar en segundo
        // plano lo que falte desde el equipo (horneada que terminó con la app cerrada)
        if (!estado?.corteLuz) asegurarCurvaFinal(hornoId)
      }
    }

    estadoPrevioRef.current = estadoActual
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estado?.estado])

  if (!horno) return null

  const temp = estado?.temperatura ?? 0
  const tempObj = estado?.tempObj ?? 0
  const estadoTxt = estado?.estado ?? 'sin datos'
  const enProceso = esProcesoActivo(estadoTxt)
  const enDirecta = estadoTxt === 'conexion_directa'
  const mesetaActual = estadoTxt === 'meseta' ? mesetaRestante(puntosTeoricos, Date.now()) : null
  const restanteMesetaMin = estadoTxt === 'meseta'
    ? (estado?.restanteMeseta ?? mesetaActual?.restanteMin ?? null)
    : null

  const finalizadoOK =
    estadoTxt === 'finalizado' ||
    estadoTxt === 'alarma_exceso' ||
    estadoTxt === 'alarma_critica'
  // Falla de sensor (firmware 3.6.4+): no es un final OK, va con LED rojo y banner propio
  const esFallaSensor = estadoTxt === 'alarma_sensor'

  const estadoConexion = calcularEstadoConexion(ultimoVia, ultimoAt)

  // Inicio programado (firmware con soporte): banner con la agenda del equipo
  const programadoInicioSeg = estado?.programadoInicio ?? 0
  const programadoIdx = estado?.programadoIdx ?? -1
  const progAgendado = programadoIdx >= 0 ? programas[programadoIdx] : undefined
  const nombreAgendado = progAgendado?.nombre || `Programa ${programadoIdx}`
  const pasosAgendado = progAgendado && Array.isArray(progAgendado.pasos) ? pasosEfectivos(progAgendado) : []
  const finAgendadoMs = pasosAgendado.some(pasoActivo)
    ? programadoInicioSeg * 1000 + duracionMinutos(pasosAgendado) * 60_000
    : null

  return (
    <>
    <div className="min-h-screen bg-neutral-950 text-white p-6 pb-24">
      <div className="max-w-md mx-auto">
      <SelectorHorno />
      <header className="mb-6 flex items-start justify-between">
        <div>
          <p className="text-xs text-neutral-400 tracking-widest uppercase">ceramientas</p>
          <h1 className="text-2xl font-bold text-white mt-1">{horno.nombre}</h1>
          {horno.potencia && (
            <p className="text-sm text-neutral-400 mt-1">{horno.potencia} W</p>
          )}
        </div>
      </header>

      <div className="mb-6 bg-neutral-900 border border-neutral-800 rounded-2xl px-4 py-3">
        <div className="flex justify-around items-center">
          <LedEstado
            activo={estadoConexion !== 'offline'}
            label={estadoConexion === 'online' ? 'Online' : estadoConexion === 'local' ? 'Local' : 'Offline'}
            color={estadoConexion === 'online' ? 'bg-green-500' : estadoConexion === 'local' ? 'bg-blue-400' : 'bg-neutral-600'}
          />
          <LedEstado
            activo={enProceso || finalizadoOK || esFallaSensor}
            label={esFallaSensor ? 'Falla de sensor' : enDirecta ? 'Relevando horno' : enProceso ? 'Horneando' : finalizadoOK ? 'Finalizado' : 'Detenido'}
            color={esFallaSensor ? 'bg-red-500' : enProceso ? 'bg-orange-500' : finalizadoOK ? 'bg-green-500' : 'bg-neutral-600'}
          />
          <LedEstado
            activo={estado?.rele ?? false}
            label={estado?.rele ? 'Resist. ON' : 'Resist. OFF'}
            color={estado?.rele ? 'bg-orange-500' : 'bg-neutral-600'}
          />
        </div>
      </div>

      {programadoInicioSeg > 0 && (
        <div className="mb-6 bg-amber-500/10 border border-amber-500/60 rounded-2xl px-4 py-3">
          <p className="text-sm font-semibold text-amber-400">⏰ Inicio programado</p>
          <p className="text-sm text-white mt-1">
            {nombreAgendado} —{' '}
            {esHoy(programadoInicioSeg * 1000)
              ? formatearDiaHora(programadoInicioSeg * 1000)
              : <span className="font-semibold text-amber-400 uppercase">{formatearDiaHora(programadoInicioSeg * 1000)}</span>}
          </p>
          {finAgendadoMs !== null && (
            <p className="text-xs text-neutral-400 mt-1">Fin estimado: {formatearDiaHora(finAgendadoMs)}</p>
          )}
          {Date.now() >= programadoInicioSeg * 1000 && (
            <p className="text-xs text-amber-300 mt-1">Hora cumplida: esperando que el equipo arranque.</p>
          )}
          <div className="flex gap-2 mt-3">
            <button
              onClick={cancelarProgramado}
              className="flex-1 py-2 border border-neutral-700 hover:bg-neutral-800 rounded-lg text-sm text-neutral-300 transition active:scale-95 duration-75"
            >
              Cancelar programación
            </button>
            <button
              onClick={() => arrancarProgramadoYa(programadoIdx, nombreAgendado)}
              disabled={programadoIdx < 0 || resguardando}
              className="flex-1 py-2 bg-orange-500 hover:bg-orange-600 disabled:opacity-50 rounded-lg text-sm font-semibold transition active:scale-95 duration-75"
            >
              {resguardando ? 'Bajando curva…' : 'Arrancar ya'}
            </button>
          </div>
        </div>
      )}

      <div className="bg-neutral-900 rounded-2xl mb-6 border border-neutral-800 overflow-hidden">
        <div className="p-6">
          {estado?.zonas && estado.zonas.length > 1 ? (
            <div className="grid grid-cols-2 gap-3">
              {estado.zonas.map((zona) => {
                // Falla de zona: fz > 0 o lectura centinela (-999). Solo con la zona online.
                const fz = zona.fz ?? 0
                const zonaConFalla = zona.online && (fz > 0 || zona.temp <= -900)
                const textoFalla =
                  fz === 1 ? 'Termocupla abierta' :
                  fz === 2 ? 'Alarma de sensor' :
                  fz === 3 ? 'Sobretemperatura' :
                  'Sin lectura'
                return (
                <div
                  key={zona.id}
                  className={`rounded-xl border ${zonaConFalla ? 'border-red-500' : 'border-neutral-800'} bg-neutral-950 p-3 text-center ${zona.online ? '' : 'opacity-40'}`}
                >
                  <p className="text-xs text-neutral-500 uppercase tracking-wider mb-1">
                    {zona.id === 0 ? 'Maestro' : `Zona ${zona.id}`}
                  </p>
                  {zona.online ? (
                    <>
                      {zonaConFalla ? (
                        <p className="text-xs font-semibold text-red-500 py-2.5">{textoFalla}</p>
                      ) : (
                        <p className="text-3xl font-bold">{zona.temp}<span className="text-base text-neutral-400 align-top">°C</span></p>
                      )}
                      <p className={`text-xs mt-1 ${zona.rele ? 'text-orange-400' : 'text-neutral-500'}`}>
                        {zona.rele ? 'Resist. ON' : 'Resist. OFF'}
                      </p>
                    </>
                  ) : (
                    <p className="text-sm text-neutral-500 mt-3">sin conexión</p>
                  )}
                </div>
                )
              })}
            </div>
          ) : (
            <p className="text-6xl font-bold text-center">{temp}<span className="text-2xl text-neutral-400 align-top">°C</span></p>
          )}
          {enProceso && tempObj > 0 && (
            <p className="text-sm text-neutral-400 mt-2 text-center">objetivo: {tempObj}°C</p>
          )}
        </div>

        {enProceso && (
          <>
            <div className="px-6 pb-2">
              <div className="w-full bg-neutral-800 rounded-full h-1.5 overflow-hidden">
                <div
                  className="h-full bg-orange-500 rounded-full transition-all"
                  style={{ width: `${Math.min(100, mesetaActual ? mesetaActual.progreso * 100 : (temp / (tempObj || 100)) * 100)}%` }}
                />
              </div>
              <p className="text-center text-xs text-neutral-400 mt-2">
                Etapa {estado?.etapa ?? 0} de {estado?.etapaTotal ?? 0}
                {' — '}
                {estadoTxt === 'meseta'
                  ? (restanteMesetaMin !== null
                      ? `Meseta a ${tempObj}°C — faltan ${restanteMesetaMin} min`
                      : `Meseta a ${tempObj}°C`)
                  : `Rampa hasta ${tempObj}°C`}
              </p>
            </div>

            <div className="border-t border-neutral-800 grid grid-cols-3 divide-x divide-neutral-800">
              <div className="py-3 text-center">
                <p className="text-xs text-neutral-500 uppercase tracking-wider">Programa</p>
                <p className="text-sm font-semibold mt-1 truncate px-2">{programaActivo?.nombre ?? '—'}</p>
              </div>
              <div className="py-3 text-center">
                <p className="text-xs text-neutral-500 uppercase tracking-wider">Tiempo</p>
                <p className="text-sm font-semibold mt-1">{estado?.horas ?? 0}h {estado?.minutos ?? 0}min</p>
              </div>
              <div className="py-3 text-center">
                <p className="text-xs text-neutral-500 uppercase tracking-wider">Temp final</p>
                <p className="text-sm font-semibold mt-1 text-orange-400">{programaActivo?.tempFinal ?? '—'}°C</p>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="bg-neutral-900 rounded-2xl p-4 border border-neutral-800 mb-6">
        <CurvaGrafico
          puntos={puntosGrafico}
          puntosTeoricos={puntosTeoricos}
          xAhora={xAhora}
          ultimoYMax={ultimoYMax}
          snapshot={snapshot}
        />
        {!enProceso && snapshot?.programaDesdeHistorial && (
          <p className="text-xs text-neutral-500 mt-2">
            Teórica reconstruida por nombre del programa. Puede diferir si lo editaste después.
          </p>
        )}
      </div>

      {/* Sin respuesta del controlador (LWT): el banner se va solo cuando llega "1" */}
      {onlineMQTT?.estado === 'offline' && offlineSostenido && mqttConectado && (
        <div className="bg-red-900/30 border border-red-800 rounded-lg p-4 mb-4">
          <p className="text-red-400 font-semibold">
            El horno perdió conexión (WiFi, corte de luz o cuelgue).{' '}
            {ultimoAt > 0
              ? `Último dato hace ${Math.floor((Date.now() - ultimoAt) / 60000)} min.`
              : 'Último dato: sin datos.'}
            {esProcesoActivo(estado?.estado) && ' Había horneada en curso: verificar el horno.'}
          </p>
        </div>
      )}

      {/* Falla de sensor: sin botón, se resetea en el controlador (UP+DOWN) */}
      {esFallaSensor && (
        <div className="bg-red-900/30 border border-red-800 rounded-lg p-4 mb-4">
          <p className="text-red-400 font-semibold">🚨 FALLA DE SENSOR — Horno detenido. Revisar termocupla antes de volver a encender.</p>
        </div>
      )}

      {estado?.corteLuz && (
        <div className="bg-red-900/30 border border-red-800 rounded-lg p-4 mb-4 flex items-center justify-between">
          <p className="text-red-400 font-semibold">⚡ Corte de luz detectado</p>
          <button
            onClick={() => { corteLuzCooldownRef.current = 0; setModalCorteLuz(true) }}
            className="text-xs text-red-400 border border-red-800 rounded px-2 py-1 hover:bg-red-900/50"
          >
            Ver opciones
          </button>
        </div>
      )}

      {/* Rampa lenta: solo con firmware que manda rls (undefined = firmware viejo, no se muestra) */}
      {estado?.rampaLenta && estado.rampaLentaSilenciada === false && (
        <div className="bg-yellow-900/30 border border-yellow-800 rounded-lg p-4 mb-4 flex items-center justify-between gap-3">
          <p className="text-yellow-400 font-semibold">Rampa lenta: la temperatura sube más despacio que lo programado</p>
          <button
            onClick={() => { feedbackBoton(); enviarCmd('silenciar_rampa_lenta') }}
            className="shrink-0 text-xs text-yellow-400 border border-yellow-800 rounded px-2 py-1 hover:bg-yellow-900/50 transition active:scale-95 duration-75"
          >
            🔕 Silenciar
          </button>
        </div>
      )}

      {estado?.rampaLenta && estado.rampaLentaSilenciada === true && (
        <p className="text-xs text-yellow-600/80 mb-4">Rampa lenta (silenciada hasta el próximo cambio de etapa)</p>
      )}

      {estado?.rampaRapida && (
        <div className="bg-yellow-900/30 border border-yellow-800 rounded-lg p-4 mb-4 flex items-center justify-between">
          <p className="text-yellow-400 font-semibold">⚠ Rampa rápida</p>
          <button
            onClick={() => { rampaRapidaShownRef.current = false; setModalRampaRapida(true) }}
            className="text-xs text-yellow-400 border border-yellow-800 rounded px-2 py-1 hover:bg-yellow-900/50"
          >
            Ver alerta
          </button>
        </div>
      )}

      {estado?.termocuplaAbierta && (
        <div className="bg-orange-900/30 border border-orange-800 rounded-lg p-4 mb-4 flex items-center justify-between">
          <p className="text-orange-400 font-semibold">🌡️ Termocupla abierta — pausado</p>
          <button
            onClick={() => { termocuplaShownRef.current = false; setModalTermocupla(true) }}
            className="text-xs text-orange-400 border border-orange-800 rounded px-2 py-1 hover:bg-orange-900/50"
          >
            Ver opciones
          </button>
        </div>
      )}

      {enProceso && (
        <div className="flex justify-center mb-4">
          <button
            onClick={parar}
            className="px-12 py-3 bg-red-600 hover:bg-red-700 active:scale-95 rounded-lg font-bold tracking-wider transition-all duration-75"
          >
            PARAR
          </button>
        </div>
      )}

      {curvaFinal === 'bajando' && !enProceso && (
        <p className="text-center text-xs text-neutral-400 mb-2">Completando curva…</p>
      )}

      {curvaFinal !== null && !enProceso && snapshot && snapshot.terminada !== true && (
        <div className="bg-yellow-900/30 border border-yellow-800 rounded-lg p-4 mb-4 flex items-center justify-between gap-3">
          <p className="text-yellow-400 font-semibold">Faltan datos finales</p>
          <button
            onClick={() => { feedbackBoton(); fallosFinalRef.current = 0; asegurarCurvaFinal(horno.hornoId) }}
            disabled={curvaFinal === 'bajando'}
            className="shrink-0 text-xs text-yellow-400 border border-yellow-800 rounded px-2 py-1 hover:bg-yellow-900/50 disabled:opacity-50 transition active:scale-95 duration-75"
          >
            Reintentar
          </button>
        </div>
      )}

      {!enProceso && snapshot && (
        <div className="flex justify-center mb-4">
          <button
            onClick={exportar}
            disabled={exportando || curvaFinal === 'bajando'}
            className="px-6 py-3 bg-neutral-800 hover:bg-neutral-700 active:scale-95 rounded-lg font-semibold tracking-wide transition-all duration-75 border border-neutral-700 disabled:opacity-50"
          >
            {exportando ? 'Preparando...' : snapshot.modo === 'directa' ? 'Exportar informe / curva' : 'Exportar informe'}
          </button>
        </div>
      )}

      </div>
    </div>

    {/* Toast stack — eventos del firmware */}
    {toasts.length > 0 && (
      <div className="fixed top-4 left-0 right-0 z-50 flex flex-col items-center gap-2 px-4 pointer-events-none">
        {toasts.map(t => (
          <div key={t.id} className={`rounded-xl px-4 py-3 text-sm font-semibold shadow-lg w-full max-w-sm text-center pointer-events-auto
            ${t.tipo === 'error' ? 'bg-red-900/95 text-red-100 border border-red-700' :
              t.tipo === 'warn'  ? 'bg-yellow-900/95 text-yellow-100 border border-yellow-700' :
                                   'bg-neutral-800/95 text-white border border-neutral-600'}`}>
            {t.msg}
          </div>
        ))}
      </div>
    )}

    {/* Modal — Corte de luz */}
    {modalCorteLuz && (
      <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
        <div className="bg-neutral-900 border border-neutral-700 rounded-2xl p-6 w-full max-w-sm">
          <h2 className="text-xl font-bold text-white mb-2">⚡ Corte de luz — {horno.nombre}</h2>
          <p className="text-neutral-400 text-sm mb-1">Suministro reestablecido.</p>
          {(estado?.temperatura ?? 0) > 0 && (
            <p className="text-white text-sm mb-4">
              Temperatura del horno:{' '}
              <span className="text-orange-400 font-bold">{Math.round(estado!.temperatura)}°C</span>
            </p>
          )}
          <p className="text-neutral-300 text-sm mb-6">¿Continuamos la horneada?</p>
          <div className="flex gap-3">
            <button
              onClick={() => { if (!confirm('¿Cancelar la horneada?')) return; feedbackBoton(); setModalCorteLuz(false); cancelarRetryContinuar(); enviarCmd('detener') }}
              className="flex-1 py-3 border border-neutral-600 rounded-xl text-neutral-300 font-semibold hover:bg-neutral-800 active:scale-95 transition-all duration-75"
            >
              Cancelar
            </button>
            <button
              onClick={() => {
                feedbackBoton()
                setModalCorteLuz(false)
                continuarRetriesRef.current = 0
                enviarCmd('continuar')
                agendarRetryContinuar()
              }}
              className="flex-1 py-3 bg-orange-600 hover:bg-orange-700 active:scale-95 rounded-xl text-white font-bold transition-all duration-75"
            >
              Continuar
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Modal — Rampa rápida */}
    {modalRampaRapida && (
      <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
        <div className="bg-neutral-900 border border-red-800 rounded-2xl p-6 w-full max-w-sm">
          <h2 className="text-xl font-bold text-red-400 mb-2">⚡ Rampa acelerada — {horno.nombre}</h2>
          <p className="text-neutral-400 text-sm mb-2">
            La temperatura sube <span className="text-red-400 font-bold">más rápido de lo programado</span>.
          </p>
          {(estado?.temperatura ?? 0) > 0 && (
            <p className="text-white text-sm mb-2">
              Temperatura actual:{' '}
              <span className="text-orange-400 font-bold">{Math.round(estado!.temperatura)}°C</span>
            </p>
          )}
          <p className="text-neutral-400 text-sm mb-1">
            Posible <span className="text-red-400 font-bold">contacto pegado</span> en el SSR o contactor.
          </p>
          <p className="text-white font-bold text-sm mb-6">Desconectá la alimentación del horno ahora.</p>
          <div className="flex gap-3">
            <button
              onClick={() => { feedbackBoton(); setModalRampaRapida(false); enviarCmd('detener') }}
              className="flex-1 py-3 border border-neutral-600 rounded-xl text-neutral-300 font-semibold hover:bg-neutral-800 active:scale-95 transition-all duration-75"
            >
              Detener proceso
            </button>
            <button
              onClick={() => { feedbackBoton(); setModalRampaRapida(false); enviarCmd('cancelar_alarma') }}
              className="flex-1 py-3 bg-red-700 hover:bg-red-800 active:scale-95 rounded-xl text-white font-bold transition-all duration-75"
            >
              Ya desconecté
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Modal — Termocupla abierta */}
    {modalTermocupla && (
      <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
        <div className="bg-neutral-900 border border-orange-800 rounded-2xl p-6 w-full max-w-sm">
          <h2 className="text-xl font-bold text-orange-400 mb-2">🌡️ Termocupla abierta — {horno.nombre}</h2>
          <p className="text-neutral-400 text-sm mb-2">
            Se perdió la lectura de temperatura. El horno <span className="text-orange-400 font-bold">cortó la resistencia automáticamente</span> y quedó en pausa.
          </p>
          <p className="text-neutral-300 text-sm mb-4">
            Si tenés termocupla de repuesto, podés cambiarla desde afuera sin riesgo eléctrico — la horneada retoma sola al detectar una lectura válida cercana a la anterior.
          </p>
          <p className="text-neutral-300 text-sm mb-6">
            Si no tenés repuesto a mano, detené la horneada.
          </p>
          <div className="flex gap-3">
            <button
              onClick={() => { feedbackBoton(); setModalTermocupla(false); enviarCmd('detener') }}
              className="flex-1 py-3 border border-neutral-600 rounded-xl text-neutral-300 font-semibold hover:bg-neutral-800 active:scale-95 transition-all duration-75"
            >
              Detener horneada
            </button>
            <button
              onClick={() => { feedbackBoton(); termocuplaEsperarRef.current = true; setModalTermocupla(false); enviarCmd('cancelar_alarma') }}
              className="flex-1 py-3 bg-orange-600 hover:bg-orange-700 active:scale-95 rounded-xl text-white font-bold transition-all duration-75"
            >
              Esperar
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Modal — Confirmar termocupla insertada */}
    {modalConfirmarTermocupla && (
      <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
        <div className="bg-neutral-900 border border-orange-800 rounded-2xl p-6 w-full max-w-sm">
          <h2 className="text-xl font-bold text-orange-400 mb-2">Antes de continuar</h2>
          <p className="text-neutral-300 text-sm mb-4">
            Insertá la nueva termocupla dentro del horno. Recién ahí tocá Continuar.
          </p>
          <p className="text-neutral-400 text-sm mb-6">
            Si continuás sin haberla insertado, el sistema puede tomar una lectura fría como válida y sobrecalentar al reconectar.
          </p>
          <div className="flex gap-3">
            <button
              onClick={() => { feedbackBoton(); setModalConfirmarTermocupla(false); enviarCmd('detener') }}
              className="flex-1 py-3 border border-neutral-600 rounded-xl text-neutral-300 font-semibold hover:bg-neutral-800 active:scale-95 transition-all duration-75"
            >
              Detener horneada
            </button>
            <button
              onClick={() => { feedbackBoton(); setModalConfirmarTermocupla(false); enviarCmd('confirmar_termocupla') }}
              className="flex-1 py-3 bg-orange-600 hover:bg-orange-700 active:scale-95 rounded-xl text-white font-bold transition-all duration-75"
            >
              Ya está en el horno — Continuar
            </button>
          </div>
        </div>
      </div>
    )}

    {modalNtfy && horno && (
      <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
        <div className="bg-neutral-900 border border-neutral-700 rounded-2xl p-6 max-w-sm w-full">
          <h2 className="text-lg font-bold text-white mb-1">Activá las alertas en tu celular</h2>
          <p className="text-sm text-neutral-400 mb-5">El horno te avisa cuando termina, si hay corte de luz o alguna alarma — aunque tengas la pantalla apagada.</p>

          <div className="flex flex-col gap-5 mb-6">

            {/* Paso 1 */}
            <div className="flex gap-3">
              <span className="w-6 h-6 rounded-full bg-orange-500 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">1</span>
              <div className="flex-1">
                <p className="text-sm text-white font-semibold mb-0.5">Descargá la app <em>ntfy</em></p>
                <p className="text-xs text-neutral-400 mb-2">Es gratis y no necesitás crear una cuenta.</p>
                <div className="flex gap-2">
                  <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noopener noreferrer"
                    className="flex-1 py-2 bg-neutral-700 hover:bg-neutral-600 rounded-xl text-white text-xs text-center font-medium transition-colors">
                    Descargar para Android
                  </a>
                  <a href="https://apps.apple.com/app/ntfy/id1625396347" target="_blank" rel="noopener noreferrer"
                    className="flex-1 py-2 bg-neutral-700 hover:bg-neutral-600 rounded-xl text-white text-xs text-center font-medium transition-colors">
                    Descargar para iPhone
                  </a>
                </div>
              </div>
            </div>

            {/* Paso 2 */}
            <div className="flex gap-3">
              <span className="w-6 h-6 rounded-full bg-orange-500 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">2</span>
              <div className="flex-1">
                <p className="text-sm text-white font-semibold mb-2">Copiá el nombre de tu horno</p>
                <div className="bg-neutral-800 rounded-xl px-3 py-2.5 flex items-center justify-between gap-2">
                  <p className="text-orange-400 font-mono text-xs break-all select-all">
                    ceramientas-{horno.hornoId}
                  </p>
                  <button
                    onClick={() => navigator.clipboard.writeText(`ceramientas-${horno.hornoId}`)}
                    className="shrink-0 text-xs text-neutral-300 bg-neutral-600 hover:bg-neutral-500 px-3 py-1.5 rounded-lg transition-colors font-medium"
                  >
                    Copiar
                  </button>
                </div>
              </div>
            </div>

            {/* Paso 3 */}
            <div className="flex gap-3">
              <span className="w-6 h-6 rounded-full bg-orange-500 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">3</span>
              <div>
                <p className="text-sm text-white font-semibold mb-2">Configurá la app</p>
                <ol className="flex flex-col gap-1">
                  <li className="text-xs text-neutral-300">Abrí <strong>ntfy</strong> en tu celular</li>
                  <li className="text-xs text-neutral-300">Tocá el botón <strong>"+"</strong> (abajo a la derecha)</li>
                  <li className="text-xs text-neutral-300">Pegá el nombre que copiaste y tocá <strong>Suscribirse</strong></li>
                </ol>
              </div>
            </div>

          </div>

          <button
            onClick={() => {
              if (horno?.hornoId) localStorage.setItem(`@ceramientas_ntfy_shown_${horno.hornoId}`, '1')
              setModalNtfy(false)
            }}
            className="w-full py-3 bg-orange-600 hover:bg-orange-700 active:scale-95 rounded-xl text-white font-bold text-sm transition-all duration-75"
          >
            Listo, lo configuro después
          </button>
        </div>
      </div>
    )}
    </>
  )
}
