import { STORAGE_KEYS } from './constants'
import type { Horneada } from '../types/horno'

// Fechas estimadas de entradas del historial "Sin fecha" (el equipo no tenía hora al arrancar).
// Se guardan en este dispositivo: al arrancar la próxima horneada el equipo reemplaza la curva de la
// que salía la estimación y la entrada volvería a "Sin fecha". Nada va al equipo. Todo con try/catch:
// si falla el storage, la app sigue como antes (se recalcula al abrir).

// Mismo tope que el historial del firmware (HIST_MAX): al pasarlo se descartan las más viejas
const MAX_FECHAS = 30

interface FechaGuardada { firma: string; ms: number }

// Firma de una entrada. No usa `id`: depende de la posición y se corre cuando entran horneadas nuevas.
export function firmaEntrada(e: Horneada): string {
  return `${e.programa.trim().toLowerCase()}|${e.tempMax}|${e.kWhConsumidos}|${e.costo}|${e.duracionHoras}|${e.duracionMinutos}|${e.motivo}`
}

function leerLista(hornoId: string): FechaGuardada[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.HISTORIAL_FECHAS(hornoId))
    if (!raw) return []
    const lista = JSON.parse(raw) as unknown
    if (!Array.isArray(lista)) return []
    return lista.filter((x): x is FechaGuardada =>
      !!x && typeof (x as FechaGuardada).firma === 'string' && typeof (x as FechaGuardada).ms === 'number')
  } catch {
    return []
  }
}

// firma → fecha de inicio estimada (ms)
export function leerFechasGuardadas(hornoId: string): Record<string, number> {
  const salida: Record<string, number> = {}
  for (const f of leerLista(hornoId)) salida[f.firma] = f.ms
  return salida
}

// Guarda la fecha de la firma. Si la firma ya existe NO se pisa. Devuelve true si guardó.
export function guardarFechaEntrada(hornoId: string, firma: string, ms: number): boolean {
  try {
    const lista = leerLista(hornoId)
    if (lista.some(f => f.firma === firma)) return false
    lista.push({ firma, ms })
    localStorage.setItem(STORAGE_KEYS.HISTORIAL_FECHAS(hornoId), JSON.stringify(lista.slice(-MAX_FECHAS)))
    return true
  } catch {
    return false
  }
}
