// Inicio programado: helpers compartidos entre ProgramasPage y HornoPage.
// También aloja los cálculos de pasos/duración que antes vivían en ProgramasPage.
import type { Programa, Paso } from '../types/horno'

const MARGEN_MS = 2 * 60 * 1000
const DIA_MS = 24 * 60 * 60 * 1000

export const pasoActivo = (p: Paso) => Boolean(p) && (p.velocidad !== 0 || p.temperatura !== 0 || p.tiempo !== 0)

// Aplica tempFinal al último paso activo, igual que matchPrograma.
export function pasosEfectivos(prog: Programa): Paso[] {
  const activos = prog.pasos.filter(pasoActivo)
  if ((prog.tempFinal ?? 0) > 0 && activos.length > 0) {
    const lastActivo = activos[activos.length - 1]
    const lastIdx = prog.pasos.lastIndexOf(lastActivo)
    const result = [...prog.pasos]
    result[lastIdx] = { ...result[lastIdx], temperatura: prog.tempFinal! }
    return result
  }
  return prog.pasos
}

// Duración nominal en minutos, arrancando desde 20 °C. Velocidad en °C/min × 10 (formato firmware).
export function duracionMinutos(pasos: Paso[]): number {
  let totalMin = 0
  let tempActual = 20
  for (const p of pasos) {
    if (!pasoActivo(p)) continue
    const velPorMin = Math.abs(p.velocidad) / 10
    const delta = p.temperatura - tempActual
    if (velPorMin > 0 && Math.abs(delta) > 0.5) {
      totalMin += Math.abs(delta) / velPorMin
    }
    totalMin += p.tiempo
    tempActual = p.temperatura
  }
  return totalMin
}

export function duracionTotal(pasos: Paso[]): string {
  const totalMin = duracionMinutos(pasos)
  const h = Math.floor(totalMin / 60)
  const m = Math.round(totalMin % 60)
  return `${h}:${m.toString().padStart(2, '0')} hs`
}

// Margen mínimo entre "ahora" y el arranque, y ventana hacia atrás en la que una hora se considera
// "recién pasada" (error) en vez de "mañana".
const ARRANQUE_MIN_MS = 3 * 60 * 1000
const VENTANA_PASADO_MS = 30 * 60 * 1000

export type ResultadoInicio = { ms: number; manana: boolean } | { error: 'muy_cerca' }

// Resuelve "HH:MM" a un instante de arranque, sin saltar a mañana en silencio:
// - t >= ahora + 3 min (borde incluido: justo 3 min es válido) → hoy
// - ahora − 30 min <= t < ahora + 3 min → 'muy_cerca' (ya pasó hace poco o falta muy poco)
// - t < ahora − 30 min → mañana (explícito, lo marca `manana`)
export function resolverInicio(hhmm: string, ahora: number = Date.now()): ResultadoInicio {
  const [h, m] = hhmm.split(':').map(Number)
  const d = new Date(ahora)
  d.setHours(h, m, 0, 0)
  const t = d.getTime()
  if (t >= ahora + ARRANQUE_MIN_MS) return { ms: t, manana: false }
  if (t >= ahora - VENTANA_PASADO_MS) return { error: 'muy_cerca' }
  d.setDate(d.getDate() + 1)  // setDate respeta cambios de horario
  return { ms: d.getTime(), manana: true }
}

export function inicioValido(ms: number, ahora: number = Date.now()): boolean {
  return ms >= ahora + MARGEN_MS && ms <= ahora + DIA_MS - MARGEN_MS
}

const mismoDia = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

// ¿El instante cae en el día calendario de hoy (hora local)?
export function esHoy(ms: number): boolean {
  return mismoDia(new Date(ms), new Date())
}

// "Hoy 03:00" / "Mañana 03:00" / "dd/mm 03:00" (24 h)
export function formatearDiaHora(ms: number): string {
  const d = new Date(ms)
  const dos = (n: number) => n.toString().padStart(2, '0')
  const hora = `${dos(d.getHours())}:${dos(d.getMinutes())}`
  const manana = new Date()
  manana.setDate(manana.getDate() + 1)
  if (esHoy(ms)) return `Hoy ${hora}`
  if (mismoDia(d, manana)) return `Mañana ${hora}`
  return `${dos(d.getDate())}/${dos(d.getMonth() + 1)} ${hora}`
}

// Traduce el error del firmware (o de transporte) a un texto para el usuario.
export function mensajeErrorProgramado(msg: string): string {
  switch (msg) {
    case 'zona_esclava': return 'Este equipo es una zona secundaria. Programá desde el principal.'
    case 'horno_ocupado': return 'El horno está en uso. Detené la horneada antes de programar.'
    case 'corte_pendiente': return 'Hay un corte de luz sin resolver. Elegí continuar o detener primero.'
    case 'sin_hora': return 'El horno todavía no tiene la hora. Verificá que tenga internet.'
    case 'inicio_fuera_de_rango': return 'La hora tiene que estar entre 2 minutos y 24 horas desde ahora.'
    case 'muy_cerca': return 'Esa hora ya pasó o falta muy poco. Elegí una hora al menos 3 min adelante.'
    case 'programa_inexistente': return 'El programa no existe en el horno.'
  }
  if (msg.includes('not found') || msg.includes('HTTP 404')) {
    return 'Este horno no admite inicio programado. Actualizá el firmware.'
  }
  if (msg.includes('MQTT no conectado') || msg.includes('Timeout MQTT request') || msg.includes('Sin password guardada')) {
    return 'Sin conexión con el horno. Verificá que esté encendido y con wifi.'
  }
  return msg
}
