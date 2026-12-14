import type { Paso, PuntoCurva } from '../types/horno'
import { calcularCurvaPrograma } from './curvaTeorica'

// Hasta cuánto después del origen puede llegar el primer punto real para re-anclar (2 min)
const MAX_DESFASE_MS = 120000
// Diferencia de temperatura a partir de la cual no es un inicio limpio (reanudación tras un corte)
const MAX_DIF_TEMP = 15
// Si el primer punto real ya coincide con el origen, la teórica ya está anclada ahí
const TOL_YA_ANCLADA_MS = 1000
const TOL_YA_ANCLADA_TEMP = 0.5

// El firmware sella el primer punto de la curva un minuto después del arranque (minutos enteros) y el
// horno salta varios grados en ese minuto: con la teórica arrancando en el origen (tempInicio) y el primer
// punto real ya más arriba, la real sale adelantada un tramo constante contra los nodos. Acá se permite UN
// solo corrimiento global del origen: la teórica del programa se recalcula arrancando en el primer punto
// real (hora y temperatura). No es por tramos ni por etapas, y la curva real no se toca.
// Solo para DIBUJAR: store, snapshot guardado, localStorage e informes siguen con la teórica cruda.
// Pura, no muta. Devuelve `teorica` tal cual cuando no corresponde re-anclar.
export function anclarTeoricaEnPrimerPunto(
  pasos: Paso[] | null | undefined,
  teorica: PuntoCurva[],
  real: { t: number; temp: number }[],
): PuntoCurva[] {
  try {
    if (!pasos || pasos.length === 0 || teorica.length < 2 || real.length === 0) return teorica
    // Arranque en caliente o reconstrucción: el origen ya es un punto real, no se toca
    if (teorica.some(p => p.ancla)) return teorica

    const origen = teorica[0]
    const primer = real.reduce((a, b) => (b.t < a.t ? b : a))
    const dt = primer.t - origen.t
    if (dt < 0 || dt > MAX_DESFASE_MS) return teorica
    const dTemp = Math.abs(primer.temp - origen.temp)
    if (dTemp > MAX_DIF_TEMP) return teorica
    if (dt <= TOL_YA_ANCLADA_MS && dTemp < TOL_YA_ANCLADA_TEMP) return teorica

    const nueva = calcularCurvaPrograma(pasos, primer.temp, primer.t)
    if (nueva.length < 2 || nueva.some(p => p.ancla)) return teorica
    return nueva
  } catch (e) {
    console.error('[anclarTeoricaEnPrimerPunto]', e)
    return teorica
  }
}
