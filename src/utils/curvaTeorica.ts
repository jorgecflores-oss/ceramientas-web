import type { Paso, PuntoCurva } from '../types/horno'

const pasoActivo = (p: Paso): boolean =>
  p.velocidad !== 0 || p.temperatura !== 0 || p.tiempo !== 0

// Margen con el que una etapa se da por cumplida. El firmware nuevo cumple a temperatura exacta
// (decisión 2026-12-15). El firmware viejo usa objetivo − 2 °C: diferencia aceptada, solo se nota en
// un arranque en caliente a menos de 2 °C del objetivo de una etapa.
export const TOLERANCIA_TEMP = 0
// Temperatura de partida supuesta para dibujar el tramo previo a un arranque en caliente
const TEMP_BASE = 20

// Regla de salto del firmware (calcularPasoParaTemperatura): arrancando en caliente, las etapas
// iniciales ya cumplidas no se ejecutan. Devuelve el índice en `pasos` de la primera que sí; si
// todas están cumplidas, el de la última activa. La usan la curva teórica y el informe.
export function primerPasoPendiente(pasos: Paso[], tempInicio: number): number {
  let ultimoActivo = 0
  for (let i = 0; i < pasos.length; i++) {
    const p = pasos[i]
    if (!pasoActivo(p)) continue
    ultimoActivo = i
    const cumplido = p.temperatura > 0 && (p.velocidad >= 0
      ? tempInicio >= p.temperatura - TOLERANCIA_TEMP
      : tempInicio <= p.temperatura + TOLERANCIA_TEMP)
    if (!cumplido) return i
  }
  return ultimoActivo
}

export function calcularCurvaTeorica(
  pasos: Paso[],
  tempInicio: number,
  timestampInicio: number,
  // false cuando quien llama ya eligió desde qué paso dibujar (informe con ventana a mitad de programa)
  saltearCumplidas = true
): PuntoCurva[] {
  const puntos: PuntoCurva[] = []
  let t = timestampInicio
  let tempActual = tempInicio

  puntos.push({ t, temp: tempActual })

  const desde = saltearCumplidas ? primerPasoPendiente(pasos, tempInicio) : 0

  for (const paso of pasos.slice(desde)) {
    if (!pasoActivo(paso)) continue
    const velPorMin = Math.abs(paso.velocidad) / 10
    const delta = paso.temperatura - tempActual

    if (velPorMin > 0 && Math.abs(delta) > 0.5) {
      t += (Math.abs(delta) / velPorMin) * 60000
    }

    puntos.push({ t, temp: paso.temperatura })
    tempActual = paso.temperatura

    if (paso.tiempo > 0) {
      t += paso.tiempo * 60000
      puntos.push({ t, temp: paso.temperatura })
    }
  }

  const lastActivo = [...pasos].reverse().find(pasoActivo)
  if (lastActivo && lastActivo.temperatura > 0 && puntos.length > 1) {
    puntos[puntos.length - 1] = {
      ...puntos[puntos.length - 1],
      temp: lastActivo.temperatura,
    }
  }

  return puntos
}

// Teórica que se muestra: el programa completo. En arranque en caliente se antepone, desde 20 °C,
// el tramo que el horno ya tenía cumplido. De `tAncla` en adelante es igual a calcularCurvaTeorica
// (lo que ejecuta el firmware) y su primer punto lleva `ancla`. Sin salto devuelve esa misma curva.
export function calcularCurvaPrograma(pasos: Paso[], tempInicio: number, tAncla: number): PuntoCurva[] {
  const desdeArranque = calcularCurvaTeorica(pasos, tempInicio, tAncla)
  if (primerPasoPendiente(pasos, tempInicio) <= pasos.findIndex(pasoActivo)) return desdeArranque
  const t0 = calcularT0Virtual(pasos, tempInicio, tAncla, TEMP_BASE)
  // Margen de 1 s: el redondeo de t0 no debe duplicar el punto del ancla
  const previos = calcularCurvaTeorica(pasos, TEMP_BASE, t0, false).filter(p => p.t < tAncla - 1000)
  if (previos.length === 0) return desdeArranque
  const [arranque, ...resto] = desdeArranque
  return [...previos, { ...arranque, ancla: true }, ...resto]
}

// Recorta el tramo antepuesto por calcularCurvaPrograma: queda la curva desde el arranque real
export function curvaDesdeArranque(puntos: PuntoCurva[]): PuntoCurva[] {
  const i = puntos.findIndex(p => p.ancla)
  return i > 0 ? puntos.slice(i) : puntos
}

export function calcularT0Virtual(
  pasos: Paso[],
  tempActual: number,
  tInicio: number,
  tempBase = TEMP_BASE
): number {
  if (tempActual <= tempBase) return tInicio
  const curvaRel = calcularCurvaTeorica(pasos, tempBase, 0, false)
  if (curvaRel.length < 2) return tInicio

  for (let i = 1; i < curvaRel.length; i++) {
    const p0 = curvaRel[i - 1]
    const p1 = curvaRel[i]
    const lo = Math.min(p0.temp, p1.temp)
    const hi = Math.max(p0.temp, p1.temp)
    if (hi > lo && tempActual >= lo && tempActual <= hi) {
      const ratio = (tempActual - p0.temp) / (p1.temp - p0.temp)
      return tInicio - Math.round(p0.t + ratio * (p1.t - p0.t))
    }
  }
  return tInicio - curvaRel[curvaRel.length - 1].t
}
