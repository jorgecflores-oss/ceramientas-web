import type { Paso, PuntoCurva } from '../types/horno'
import { primerPasoPendiente, TOLERANCIA_TEMP } from './curvaTeorica'
import { pasoActivo } from './programado'

// El firmware pasa de etapa al llegar a objetivo − TOLERANCIA_TEMP: la meseta cuenta desde esa
// llegada y la rampa siguiente parte de la temperatura real. Acá se rehace la teórica desde el
// arranque tomando de la curva real el momento de cada cambio de etapa; sin cruce, vale la hora
// programada (misma curva que calcularCurvaTeorica). Solo para dibujar: no modifica lo guardado.
export function ajustarTeoricaPorEtapas(
  pasos: Paso[] | null | undefined,
  teorica: PuntoCurva[],
  real: { t: number; temp: number }[],
): PuntoCurva[] {
  try {
    if (!pasos || pasos.length === 0 || teorica.length < 2 || real.length < 2) return teorica

    // En arranque en caliente lo anterior al ancla es reconstrucción y queda igual
    const iAncla = teorica.findIndex(p => p.ancla)
    const iArranque = iAncla >= 0 ? iAncla : 0
    const arranque = teorica[iArranque]
    let t = arranque.t
    let temp = arranque.temp
    const salida: PuntoCurva[] = [{ ...arranque }]
    const agregar = (tp: number, tempP: number, marcas: Pick<PuntoCurva, 'intermedio' | 'objetivo'> = {}) => {
      const ultimo = salida[salida.length - 1]
      if (ultimo.t !== tp || ultimo.temp !== tempP) salida.push({ t: tp, temp: tempP, ...marcas })
      // Ya estaba el punto: si ahora es el nodo del programa, deja de ser auxiliar
      else if (marcas.objetivo !== undefined) salida[salida.length - 1] = { t: tp, temp: tempP, ...marcas }
    }

    for (const paso of pasos.slice(primerPasoPendiente(pasos, temp))) {
      if (!pasoActivo(paso)) continue
      const objetivo = paso.temperatura
      const velAbs = Math.abs(paso.velocidad) / 10
      const delta = objetivo - temp
      const tProg = velAbs > 0 && Math.abs(delta) > 0.5 ? t + (Math.abs(delta) / velAbs) * 60000 : t
      const cruce = real.find(p => p.t >= t && (delta >= 0
        ? p.temp >= objetivo - TOLERANCIA_TEMP
        : p.temp <= objetivo + TOLERANCIA_TEMP))
      const tFin = cruce ? cruce.t : tProg

      if (tFin < tProg) {
        // Llegó antes de lo programado: la rampa se corta ahí
        salida.push({ t: tFin, temp: temp + Math.sign(delta) * velAbs * (tFin - t) / 60000, intermedio: true })
      } else {
        // Llegó tarde: la rampa recién llega al objetivo en el cruce (sin tramo plano, el programa
        // no tiene meseta ahí). Sin cruce, o a horario, vale la hora programada.
        salida.push({ t: tFin > tProg + 1000 ? tFin : tProg, temp: objetivo })
      }

      if (paso.tiempo > 0) {
        agregar(tFin, objetivo)
        t = tFin + paso.tiempo * 60000
        temp = objetivo
        salida.push({ t, temp })
      } else {
        t = tFin
        temp = cruce ? cruce.temp : objetivo
        // La rampa siguiente se dibuja desde la temperatura real del cambio de etapa
        // Llegando antes, este punto hace de nodo de la etapa; llegando tarde el nodo ya está dibujado
        if (cruce) agregar(t, temp, tFin < tProg ? { objetivo } : { intermedio: true })
      }
    }

    const ultimoActivo = [...pasos].reverse().find(pasoActivo)
    if (ultimoActivo && ultimoActivo.temperatura > 0 && salida.length > 1) {
      salida[salida.length - 1] = { ...salida[salida.length - 1], temp: ultimoActivo.temperatura }
    }

    return [...teorica.slice(0, iArranque), ...salida]
  } catch (e) {
    console.error('[ajustarTeoricaPorEtapas]', e)
    return teorica
  }
}
