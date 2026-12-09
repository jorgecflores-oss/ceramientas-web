import { useEffect, useRef, useState } from 'react'
import { useHornoStore } from '../store/hornoStore'
import { suscribirEstado } from '../services/mqttService'
import { calcularEstadoConexion } from './conexion'
import { esProgramaActivo } from '../types/horno'

// Guardar un programa (o restaurar predefinidos) con horneada en curso pisa los pasos vivos en la
// RAM del equipo, en todas las versiones de firmware: el horno cambia de programa a mitad de horneada.
export const MSG_HORNEADA_EN_CURSO = 'Hay una horneada en curso. No se pueden guardar programas ahora. Esperá a que termine.'

interface EstadoVivo {
  hornoId: string
  estado: string
  at: number
}

// El estado del store solo se actualiza con HornoPage montada: en las demás pestañas queda congelado.
// Este hook escucha el estado mientras la pestaña está abierta, sin escribir en el store (HornoPage
// detecta arranque y fin de horneada por los cambios de ese estado).
export function useGuardaHorneada(hornoId: string | undefined) {
  const [vivo, setVivo] = useState<EstadoVivo | null>(null)
  const vivoRef = useRef<EstadoVivo | null>(null)
  const estadoStore = useHornoStore(s => hornoId ? s.estados[hornoId]?.estado : undefined)

  useEffect(() => {
    if (!hornoId) return
    return suscribirEstado(hornoId, data => {
      const nuevo = { hornoId, estado: data.estado, at: Date.now() }
      vivoRef.current = nuevo
      setVivo(nuevo)
    })
  }, [hornoId])

  const enCurso = esProgramaActivo(vivo && vivo.hornoId === hornoId ? vivo.estado : estadoStore)

  // Se llama justo antes de escribir en el equipo. false = no enviar nada.
  // Con LED Offline no se sabe qué está haciendo el horno: se pregunta con el texto recibido.
  function puedeEscribir(preguntaOffline: string): boolean {
    if (!hornoId) return false
    const st = useHornoStore.getState()
    const v = vivoRef.current?.hornoId === hornoId ? vivoRef.current : null
    if (esProgramaActivo(v ? v.estado : st.estados[hornoId]?.estado)) {
      alert(MSG_HORNEADA_EN_CURSO)
      return false
    }
    const conexion = v
      ? calcularEstadoConexion('mqtt', v.at)
      : calcularEstadoConexion(st.ultimoVia[hornoId] ?? null, st.ultimoRespuestaAt[hornoId] ?? 0)
    return conexion !== 'offline' || confirm(preguntaOffline)
  }

  return { enCurso, puedeEscribir }
}
