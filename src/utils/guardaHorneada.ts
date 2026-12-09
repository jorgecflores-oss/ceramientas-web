import { useEffect, useRef, useState } from 'react'
import { useHornoStore } from '../store/hornoStore'
import { suscribirEstado, suscribirCurvaMeta } from '../services/mqttService'
import { hornoRequest } from '../services/hornoService'
import { calcularEstadoConexion } from './conexion'
import { esProgramaActivo, esProcesoActivo } from '../types/horno'
import { FW_MIN_GUARDA_SELECTIVA } from './constants'
import { versionAlMenos } from './version'

// Guardar un programa (o restaurar predefinidos) con horneada en curso pisa los pasos vivos en la
// RAM del equipo: el horno cambia de programa a mitad de horneada. Desde FW_MIN_GUARDA_SELECTIVA
// el firmware guarda los demás personalizados sin tocar la RAM y solo bloquea el que está corriendo.
export const MSG_HORNEADA_EN_CURSO = 'Hay una horneada en curso. No se pueden guardar programas ahora. Esperá a que termine.'
export const MSG_PROGRAMA_EN_MARCHA = 'Este programa se está ejecutando. No se puede modificar hasta que termine la horneada.'

const REINTENTO_VERSION_MS = 15_000

interface EstadoVivo {
  hornoId: string
  estado: string
  programadoInicio?: number
  at: number
}

// El estado del store solo se actualiza con HornoPage montada: en las demás pestañas queda congelado.
// Este hook escucha el estado mientras la pestaña está abierta, sin escribir en el store (HornoPage
// detecta arranque y fin de horneada por los cambios de ese estado).
export function useGuardaHorneada(hornoId: string | undefined) {
  const [vivo, setVivo] = useState<EstadoVivo | null>(null)
  const vivoRef = useRef<EstadoVivo | null>(null)
  const estadoStore = useHornoStore(s => hornoId ? s.estados[hornoId]?.estado : undefined)
  const programadoStore = useHornoStore(s => hornoId ? s.estados[hornoId]?.programadoInicio : undefined)

  useEffect(() => {
    if (!hornoId) return
    return suscribirEstado(hornoId, data => {
      const nuevo = { hornoId, estado: data.estado, programadoInicio: data.programadoInicio, at: Date.now() }
      vivoRef.current = nuevo
      setVivo(nuevo)
    })
  }, [hornoId])

  // idx del programa en marcha, del curvaMeta retenido del equipo
  const [meta, setMeta] = useState<{ hornoId: string; idx: number } | null>(null)
  const metaRef = useRef<{ hornoId: string; idx: number } | null>(null)

  useEffect(() => {
    if (!hornoId) return
    return suscribirCurvaMeta(hornoId, raw => {
      let nuevo: { hornoId: string; idx: number } | null = null
      if (raw) {
        try {
          const idx = (JSON.parse(raw) as { idx?: unknown }).idx
          if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < 44) nuevo = { hornoId, idx }
        } catch (e) { console.error('[CURVA_META] parse error', e) }
      }
      metaRef.current = nuevo
      setMeta(nuevo)
    })
  }, [hornoId])

  const actual = vivo && vivo.hornoId === hornoId ? vivo : null
  const enCurso = esProgramaActivo(actual ? actual.estado : estadoStore)
  // Incluye Conexión Directa: para lo que reinicia el equipo
  const enProceso = esProcesoActivo(actual ? actual.estado : estadoStore)
  const programadoInicio = (actual ? actual.programadoInicio : programadoStore) ?? 0

  // Versión del firmware: se le pregunta al equipo en cada horneada. La guardada en el store es la
  // del día de la vinculación y no se entera de actualizaciones ni de vueltas atrás.
  const [fw, setFw] = useState<{ hornoId: string; version: string } | null>(null)
  const fwRef = useRef<{ hornoId: string; version: string } | null>(null)

  useEffect(() => {
    if (!hornoId || !enCurso) return
    let cancelado = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function consultar(id: string) {
      const info = await hornoRequest(id, 'info', 'GET')
        .then(r => r.data as { hornoId?: string; version?: string })
        .catch(() => null)
      if (cancelado) return
      // Una IP cacheada vieja puede contestar con otro horno
      if (info?.version && (!info.hornoId || info.hornoId === id)) {
        fwRef.current = { hornoId: id, version: info.version }
        setFw(fwRef.current)
      } else {
        timer = setTimeout(() => consultar(id), REINTENTO_VERSION_MS)
      }
    }
    consultar(hornoId)
    return () => {
      cancelado = true
      clearTimeout(timer)
      fwRef.current = null
      setFw(null)
    }
  }, [hornoId, enCurso])

  const fwSelectivo = fw !== null && fw.hornoId === hornoId && versionAlMenos(fw.version, FW_MIN_GUARDA_SELECTIVA)
  // true = con horneada en curso se pueden crear y editar los demás programas
  const guardaSelectiva = fwSelectivo && meta !== null && meta.hornoId === hornoId

  // Lectura al momento del click (no la del último render). Lo escuchado en esta pestaña manda
  // sobre el store; sin ningún mensaje todavía, vale lo que dejó HornoPage.
  function leer() {
    const st = useHornoStore.getState()
    const guardado = hornoId ? st.estados[hornoId] : undefined
    const v = vivoRef.current && vivoRef.current.hornoId === hornoId ? vivoRef.current : null
    return {
      estado: v ? v.estado : guardado?.estado,
      programadoInicio: (v ? v.programadoInicio : guardado?.programadoInicio) ?? 0,
      conexion: v
        ? calcularEstadoConexion('mqtt', v.at)
        : calcularEstadoConexion(
            hornoId ? st.ultimoVia[hornoId] ?? null : null,
            hornoId ? st.ultimoRespuestaAt[hornoId] ?? 0 : 0,
          ),
    }
  }

  // Tras agendar desde esta pestaña: reflejarlo sin esperar el próximo mensaje del equipo
  function anotarProgramado(inicioEpochSeg: number) {
    if (!vivoRef.current || vivoRef.current.hornoId !== hornoId) return
    vivoRef.current = { ...vivoRef.current, programadoInicio: inicioEpochSeg }
    setVivo(vivoRef.current)
  }

  // ¿Se puede guardar o borrar el programa idx? Lee los valores vivos: sirve para pintar los
  // botones y para la guarda al click. Con horneada en curso, solo personalizados que no estén
  // corriendo, y solo con firmware selectivo e idx en marcha conocido.
  function puedeEscribirPrograma(idx: number): boolean {
    if (!esProgramaActivo(leer().estado)) return true
    const f = fwRef.current
    const m = metaRef.current
    if (!f || f.hornoId !== hornoId || !versionAlMenos(f.version, FW_MIN_GUARDA_SELECTIVA)) return false
    if (!m || m.hornoId !== hornoId) return false
    return idx >= 4 && idx !== m.idx
  }

  // Se llama justo antes de escribir en el equipo. false = no enviar nada.
  // Con LED Offline no se sabe qué está haciendo el horno: se pregunta con el texto recibido.
  function puedeEscribir(
    preguntaOffline: string,
    msgEnCurso = MSG_HORNEADA_EN_CURSO,
    ocupado: (estado?: string | null) => boolean = esProgramaActivo,
  ): boolean {
    if (!hornoId) return false
    const { estado, conexion } = leer()
    if (ocupado(estado)) {
      alert(msgEnCurso)
      return false
    }
    return conexion !== 'offline' || confirm(preguntaOffline)
  }

  return {
    enCurso, enProceso, guardaSelectiva, programadoInicio,
    leer, anotarProgramado, puedeEscribir, puedeEscribirPrograma,
  }
}
