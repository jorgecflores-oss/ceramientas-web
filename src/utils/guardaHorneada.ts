import { useEffect, useRef, useState } from 'react'
import { useHornoStore } from '../store/hornoStore'
import { suscribirEstado } from '../services/mqttService'
import { calcularEstadoConexion } from './conexion'
import { esProgramaActivo, esProcesoActivo } from '../types/horno'

// Guardar un programa (o restaurar predefinidos) con horneada en curso pisa los pasos vivos en la
// RAM del equipo, en todas las versiones de firmware: el horno cambia de programa a mitad de horneada.
export const MSG_HORNEADA_EN_CURSO = 'Hay una horneada en curso. No se pueden guardar programas ahora. Esperá a que termine.'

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

  const actual = vivo && vivo.hornoId === hornoId ? vivo : null
  const enCurso = esProgramaActivo(actual ? actual.estado : estadoStore)
  // Incluye Conexión Directa: para lo que reinicia el equipo
  const enProceso = esProcesoActivo(actual ? actual.estado : estadoStore)
  const programadoInicio = (actual ? actual.programadoInicio : programadoStore) ?? 0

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

  return { enCurso, enProceso, programadoInicio, leer, anotarProgramado, puedeEscribir }
}
