import { UNIX_MINIMO } from '../store/hornoStore'
import type { Snapshot } from '../store/hornoStore'

// Validaciones para ubicar una entrada de /historial "Sin fecha" (el equipo no tenía hora al
// arrancar) contra la curva guardada. Las usan resolverProgramaDesdeHistorial (exportarInforme) y
// HistorialPage (fecha estimada), así no se duplica la regla.

// Fecha válida: timestamp no nulo y posterior a 2020 (sin NTP el equipo guarda 0 o epoch chico)
export const fechaHistorialValida = (ts: number) => !!ts && ts >= 1577836800

export const maxTempReal = (historial: { temp: number }[]) =>
  historial.length > 0 ? Math.max(...historial.map(p => p.temp)) : 0

// La entrada cubre la horneada completa; la curva puede ser solo un tramo
export const tempMaxPlausible = (tempMaxEntrada: number, maxReal: number) => tempMaxEntrada >= maxReal - 10

interface EntradaHistorial {
  programa: string
  tempMax: number
  duracionHoras: number
  duracionMinutos: number
}

// Fecha de inicio estimada (ms) para la entrada más reciente sin fecha, o null si no es plausible.
// Plausible: snapshot terminado con tInicio de reloj real (> UNIX_MINIMO), temperatura máxima y nombre
// coherentes y duración dentro de max(10 min, 10 %). Solo para mostrar: no se guarda ni se manda al equipo.
export function fechaEstimadaEntrada(entrada: EntradaHistorial, snap: Snapshot | null | undefined): number | null {
  if (!snap || snap.terminada !== true || snap.historialTemp.length === 0) return null
  if (!(snap.tInicio > UNIX_MINIMO * 1000)) return null
  if (!tempMaxPlausible(entrada.tempMax, maxTempReal(snap.historialTemp))) return null
  const nombreSnap = snap.programa?.nombre?.trim().toLowerCase()
  if (nombreSnap && nombreSnap !== entrada.programa.trim().toLowerCase()) return null
  const durEntrada = entrada.duracionHoras * 60 + entrada.duracionMinutos
  const durSnap = snap.historialTemp.length > 1
    ? (snap.historialTemp[snap.historialTemp.length - 1].t - snap.historialTemp[0].t) / 60000
    : 0
  if (Math.abs(durEntrada - durSnap) > Math.max(10, durEntrada * 0.1)) return null
  return snap.tInicio
}
