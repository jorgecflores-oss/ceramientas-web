import { useState, useEffect, useRef, useMemo, useId } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { PuntoCurva } from '../types/horno'
import type { Snapshot } from '../store/hornoStore'
import { espaciarMismoMinuto } from '../utils/espaciarPuntos'
import { anclarTeoricaEnPrimerPunto } from '../utils/anclaTeorica'

const MAX_HUECO_REAL_MS = 10 * 60 * 1000  // hueco máximo entre puntos reales antes de cortar el trazo
const PAD_LEFT    = 38
const PAD_TOP     = 10
const PAD_BOTTOM  = 22
const PAD_RIGHT   = 8
const SVG_H       = 260
const PLOT_H      = SVG_H - PAD_TOP - PAD_BOTTOM
const MIN_WIN_MS  = 10 * 60 * 1000  // ancho mínimo del eje X cuando no hay curva teórica
const MARGEN_FIN  = 0.03            // aire a la derecha con teórica, como fracción del ancho total
const MIN_ZOOM_MS = 2 * 60 * 1000
const MIN_ZOOM_DEG = 20
const UMBRAL_PAN_PX = 6

interface SafariGestureEvent extends Event {
  scale: number
}

function interpolarTemp(puntos: PuntoCurva[], t: number): number {
  if (puntos.length === 0) return 0
  if (t <= puntos[0].t) return puntos[0].temp
  if (t >= puntos[puntos.length - 1].t) return puntos[puntos.length - 1].temp
  for (let i = 1; i < puntos.length; i++) {
    if (puntos[i].t >= t) {
      const ratio = (t - puntos[i - 1].t) / (puntos[i].t - puntos[i - 1].t)
      return puntos[i - 1].temp + ratio * (puntos[i].temp - puntos[i - 1].temp)
    }
  }
  return puntos[puntos.length - 1].temp
}

// Para el cursor: h:mm:ss (piso de segundos)
function formatHoraRelSeg(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

// Para las etiquetas de nodos: al minuto más cercano (46,7 min → "0:47"; 59,6 min → "1:00")
function formatHoraRelRedondeado(ms: number): string {
  const totalMin = Math.round(ms / 60000)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return `${h}:${String(m).padStart(2, '0')}`
}

function formatHoraRel(ms: number): string {
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  return `${h}:${String(m).padStart(2, '0')}`
}

// Valores de tick "redondos" (1-2-5-10 × potencia de 10) para el eje de temperatura —
// nunca un paso tipo "37.4", solo múltiplos limpios acordes al nivel de zoom.
function ticksRedondos(min: number, max: number, cantidadObjetivo: number): number[] {
  const rango = max - min
  if (!isFinite(rango) || rango <= 0) return [Math.round(min)]
  const pasoCrudo = rango / cantidadObjetivo
  const magnitud = Math.pow(10, Math.floor(Math.log10(pasoCrudo)))
  const residuo = pasoCrudo / magnitud
  let paso: number
  if (residuo < 1.5) paso = 1
  else if (residuo < 3) paso = 2
  else if (residuo < 7) paso = 5
  else paso = 10
  paso *= magnitud
  const inicio = Math.ceil(min / paso) * paso
  const ticks: number[] = []
  for (let v = inicio; v <= max + paso * 1e-6; v += paso) {
    ticks.push(Math.round(v * 100) / 100)
  }
  return ticks
}

// Mismo criterio para el eje de tiempo, en pasos redondos de minutos/horas.
const PASOS_MINUTOS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440]
// Las marcas caen en baseMs + k·paso (baseMs = arranque del proceso), no en múltiplos del reloj absoluto
function ticksTiempo(minMs: number, maxMs: number, cantidadObjetivo: number, baseMs = 0): number[] {
  const rangoMin = (maxMs - minMs) / 60000
  if (rangoMin <= 0) return [minMs]
  const pasoCrudoMin = rangoMin / cantidadObjetivo
  const pasoMin = PASOS_MINUTOS.find(p => p >= pasoCrudoMin) ?? PASOS_MINUTOS[PASOS_MINUTOS.length - 1]
  const pasoMs = pasoMin * 60000
  const inicio = baseMs + Math.ceil((minMs - baseMs) / pasoMs) * pasoMs
  const ticks: number[] = []
  for (let v = inicio; v <= maxMs + pasoMs * 1e-6; v += pasoMs) {
    ticks.push(v)
  }
  return ticks
}

interface Props {
  puntos: PuntoCurva[]
  puntosTeoricos?: PuntoCurva[]
  xAhora?: number
  ultimoYMax?: number | null
  snapshot?: Snapshot | null
  // Instante (ms) del arranque del proceso: el cero del eje de tiempo, aunque la teórica dibujada empiece después
  tCero?: number
}

interface Vista { tIni: number; tFin: number; yIni: number; yFin: number }

export function CurvaGrafico({ puntos, puntosTeoricos, xAhora, ultimoYMax, snapshot, tCero }: Props) {
  const rawId = useId()
  const uid = rawId.replace(/:/g, '')
  const containerRef = useRef<HTMLDivElement>(null)
  const [svgW, setSvgW] = useState(300)
  // Cursor táctil: instante (ms absolutos) elegido tocando el gráfico; no se oculta solo
  const [cursorT, setCursorT] = useState<number | null>(null)
  // Fin del último pan/pinch: el clic que el navegador dispara después de un gesto no mueve el cursor
  const gestoRecienteRef = useRef(0)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const initialW = Math.round(el.getBoundingClientRect().width)
    if (initialW > 0) setSvgW(initialW)
    const ro = new ResizeObserver(([entry]) => {
      setSvgW(Math.round(entry.contentRect.width))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const hayTeorica = puntosTeoricos && puntosTeoricos.length > 1
  const modoSnapshot = !hayTeorica && !!snapshot && (snapshot.historialTemp.length > 0 || snapshot.puntosTeoricos.length > 1)

  // El snapshot guarda los puntos crudos: repartir los de igual minuto, como en la curva en vivo
  const snapPuntos = useMemo(
    () => (snapshot ? espaciarMismoMinuto(snapshot.historialTemp) : null),
    [snapshot]
  )
  // Solo para dibujar: la teórica del snapshot arranca en el primer punto real (sin programa queda la guardada)
  const snapTeorica = useMemo(
    () => (snapshot && snapPuntos
      ? anclarTeoricaEnPrimerPunto(snapshot.programa?.pasos, snapshot.puntosTeoricos, snapPuntos)
      : null),
    [snapshot, snapPuntos]
  )
  const puntosEf: PuntoCurva[] = modoSnapshot && snapPuntos ? snapPuntos : puntos
  const teoricoEf: PuntoCurva[] | undefined = modoSnapshot
    ? (snapTeorica && snapTeorica.length > 1 ? snapTeorica : undefined)
    : (hayTeorica ? puntosTeoricos! : undefined)
  const xAhoraEf: number | undefined = modoSnapshot ? snapshot!.xAhoraFinal : xAhora
  const hayTeoricoEf = teoricoEf && teoricoEf.length > 1

  // Cero del eje: el arranque del proceso (origen crudo del equipo), no el origen de la teórica re-anclada
  const tCeroEf = modoSnapshot ? snapshot?.puntosTeoricos[0]?.t : tCero
  const t0 = useMemo(() => {
    if (hayTeoricoEf) return tCeroEf ?? teoricoEf![0].t
    return puntosEf.length > 0 ? puntosEf[0].t : Date.now()
  }, [hayTeoricoEf, tCeroEf, teoricoEf, puntosEf])

  const puntosEfFilt = useMemo(() => {
    return hayTeoricoEf ? puntosEf.filter(p => p.t >= t0) : puntosEf
  }, [puntosEf, hayTeoricoEf, t0])

  const { tMin: tMinDatos, tMax: tMaxDatos } = useMemo(() => {
    const teoEnd = hayTeoricoEf ? teoricoEf![teoricoEf!.length - 1].t : 0
    const realEnd = puntosEfFilt.length > 0 ? puntosEfFilt[puntosEfFilt.length - 1].t : t0
    // Con teórica se conoce la duración: el eje termina en el último dato más un margen, así un
    // programa corto ocupa todo el ancho. Sin teórica, piso de MIN_WIN_MS.
    const fin = Math.max(teoEnd, realEnd)
    if (hayTeoricoEf && fin > t0) return { tMin: t0, tMax: fin + (fin - t0) * MARGEN_FIN }
    return { tMin: t0, tMax: Math.max(realEnd, t0 + MIN_WIN_MS) }
  }, [t0, hayTeoricoEf, teoricoEf, puntosEfFilt])

  const { yMin: yMinDatos, yMax: yMaxDatos } = useMemo(() => {
    const teoMax = hayTeoricoEf ? Math.max(...teoricoEf!.map(p => p.temp)) : 0
    const realTemps = puntosEfFilt.length > 0 ? puntosEfFilt.map(p => p.temp) : [20]
    const tempInicio = hayTeoricoEf ? teoricoEf![0].temp : Math.min(...realTemps)
    const yn = Math.max(0, Math.min(tempInicio, Math.min(...realTemps)) - 10)
    let yx = Math.max(teoMax, Math.max(...realTemps), yn + 25)
    if (!hayTeoricoEf && ultimoYMax) yx = ultimoYMax
    return { yMin: yn, yMax: yx }
  }, [puntosEfFilt, hayTeoricoEf, teoricoEf, ultimoYMax])

  const [vista, setVista] = useState<Vista | null>(null)
  useEffect(() => { setVista(null) }, [t0])

  const tMin = vista?.tIni ?? tMinDatos
  const tMax = vista?.tFin ?? tMaxDatos
  const yMin = vista?.yIni ?? yMinDatos
  const yMax = vista?.yFin ?? yMaxDatos

  const tMinRef = useRef(tMin)
  const tMaxRef = useRef(tMax)
  const yMinRef = useRef(yMin)
  const yMaxRef = useRef(yMax)
  const tMinDatosRef = useRef(tMinDatos)
  const tMaxDatosRef = useRef(tMaxDatos)
  const yMinDatosRef = useRef(yMinDatos)
  const yMaxDatosRef = useRef(yMaxDatos)
  useEffect(() => { tMinRef.current = tMin; tMaxRef.current = tMax }, [tMin, tMax])
  useEffect(() => { yMinRef.current = yMin; yMaxRef.current = yMax }, [yMin, yMax])
  useEffect(() => { tMinDatosRef.current = tMinDatos; tMaxDatosRef.current = tMaxDatos }, [tMinDatos, tMaxDatos])
  useEffect(() => { yMinDatosRef.current = yMinDatos; yMaxDatosRef.current = yMaxDatos }, [yMinDatos, yMaxDatos])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    let modo: 'pinch' | 'pan-pendiente' | 'pan' | null = null
    let distanciaInicial = 0
    let vistaAlInicio: Vista = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
    let xPanInicial = 0
    let yPanInicial = 0
    let vistaAlIniciarPan: Vista = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
    let touchPinchActivo = false
    let mouseX = 0
    let mouseY = 0
    let vistaAlIniciarGesture: Vista = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }

    const distanciaEntreDedos = (t: TouchList) =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)

    const centroDesdeXY = (clientX: number, clientY: number, rect: DOMRect, v: Vista) => {
      const pw = Math.max(1, rect.width - PAD_LEFT - PAD_RIGHT)
      const ratioX = (clientX - rect.left - PAD_LEFT) / pw
      const ratioY = (clientY - rect.top - PAD_TOP) / PLOT_H
      return {
        t: v.tIni + ratioX * (v.tFin - v.tIni),
        y: v.yFin - ratioY * (v.yFin - v.yIni),
      }
    }

    const aplicarZoom = (centroT: number, centroY: number, factor: number, base: Vista) => {
      const anchoTotalT = tMaxDatosRef.current - tMinDatosRef.current
      const anchoTotalY = yMaxDatosRef.current - yMinDatosRef.current
      const nuevoAnchoT = Math.min(Math.max((base.tFin - base.tIni) * factor, MIN_ZOOM_MS), anchoTotalT)
      const nuevoAnchoY = Math.min(Math.max((base.yFin - base.yIni) * factor, MIN_ZOOM_DEG), anchoTotalY)

      let tIni = centroT - (centroT - base.tIni) * (nuevoAnchoT / (base.tFin - base.tIni))
      let tFin = tIni + nuevoAnchoT
      if (tIni < tMinDatosRef.current) { tIni = tMinDatosRef.current; tFin = tIni + nuevoAnchoT }
      if (tFin > tMaxDatosRef.current) { tFin = tMaxDatosRef.current; tIni = tFin - nuevoAnchoT }

      let yIni = centroY - (centroY - base.yIni) * (nuevoAnchoY / (base.yFin - base.yIni))
      let yFin = yIni + nuevoAnchoY
      if (yIni < yMinDatosRef.current) { yIni = yMinDatosRef.current; yFin = yIni + nuevoAnchoY }
      if (yFin > yMaxDatosRef.current) { yFin = yMaxDatosRef.current; yIni = yFin - nuevoAnchoY }

      setVista({ tIni, tFin, yIni, yFin })
    }

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        modo = 'pinch'
        distanciaInicial = distanciaEntreDedos(e.touches)
        touchPinchActivo = true
        vistaAlInicio = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
        e.preventDefault()
      } else if (e.touches.length === 1) {
        modo = 'pan-pendiente'
        xPanInicial = e.touches[0].clientX
        yPanInicial = e.touches[0].clientY
        vistaAlIniciarPan = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      const rect = el.getBoundingClientRect()
      if (modo === 'pinch' && e.touches.length === 2) {
        e.preventDefault()
        if (distanciaInicial < 1) return
        const distanciaAhora = distanciaEntreDedos(e.touches)
        const factor = distanciaInicial / distanciaAhora
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2
        const centro = centroDesdeXY(cx, cy, rect, vistaAlInicio)
        aplicarZoom(centro.t, centro.y, factor, vistaAlInicio)
      } else if ((modo === 'pan' || modo === 'pan-pendiente') && e.touches.length === 1) {
        const dx = e.touches[0].clientX - xPanInicial
        const dy = e.touches[0].clientY - yPanInicial
        if (modo === 'pan-pendiente') {
          if (Math.hypot(dx, dy) < UMBRAL_PAN_PX) return
          modo = 'pan'
        }
        e.preventDefault()
        const anchoMs = vistaAlIniciarPan.tFin - vistaAlIniciarPan.tIni
        const altoDeg = vistaAlIniciarPan.yFin - vistaAlIniciarPan.yIni
        const plotWpx = Math.max(1, rect.width - PAD_LEFT - PAD_RIGHT)
        const deltaMs = -(dx / plotWpx) * anchoMs
        const deltaDeg = (dy / PLOT_H) * altoDeg
        let tIni = vistaAlIniciarPan.tIni + deltaMs
        let tFin = vistaAlIniciarPan.tFin + deltaMs
        let yIni = vistaAlIniciarPan.yIni + deltaDeg
        let yFin = vistaAlIniciarPan.yFin + deltaDeg
        if (tIni < tMinDatosRef.current) { tIni = tMinDatosRef.current; tFin = tIni + anchoMs }
        if (tFin > tMaxDatosRef.current) { tFin = tMaxDatosRef.current; tIni = tFin - anchoMs }
        if (yIni < yMinDatosRef.current) { yIni = yMinDatosRef.current; yFin = yIni + altoDeg }
        if (yFin > yMaxDatosRef.current) { yFin = yMaxDatosRef.current; yIni = yFin - altoDeg }
        setVista({ tIni, tFin, yIni, yFin })
      }
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        if (modo === 'pan' || modo === 'pinch') gestoRecienteRef.current = Date.now()
        modo = null
        touchPinchActivo = false
      } else if (e.touches.length === 1) {
        if (modo === 'pan' || modo === 'pinch') gestoRecienteRef.current = Date.now()
        modo = 'pan-pendiente'
        xPanInicial = e.touches[0].clientX
        yPanInicial = e.touches[0].clientY
        vistaAlIniciarPan = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
      }
    }

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const factor = Math.exp(e.deltaY * 0.01)
      const base: Vista = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
      const centro = centroDesdeXY(e.clientX, e.clientY, rect, base)
      aplicarZoom(centro.t, centro.y, factor, base)
    }

    const onMouseMove = (e: MouseEvent) => {
      mouseX = e.clientX
      mouseY = e.clientY
    }

    const onGestureStart = (e: SafariGestureEvent) => {
      if (touchPinchActivo) return
      if (e.cancelable !== false) e.preventDefault()
      vistaAlIniciarGesture = { tIni: tMinRef.current, tFin: tMaxRef.current, yIni: yMinRef.current, yFin: yMaxRef.current }
    }

    const onGestureChange = (e: SafariGestureEvent) => {
      if (touchPinchActivo) return
      if (e.cancelable !== false) e.preventDefault()
      const rect = el.getBoundingClientRect()
      const cx = mouseX || rect.left + rect.width / 2
      const cy = mouseY || rect.top + rect.height / 2
      const factor = 1 / e.scale
      const centro = centroDesdeXY(cx, cy, rect, vistaAlIniciarGesture)
      aplicarZoom(centro.t, centro.y, factor, vistaAlIniciarGesture)
    }

    const onGestureEnd = (e: SafariGestureEvent) => {
      if (touchPinchActivo) return
      if (e.cancelable !== false) e.preventDefault()
    }

    el.addEventListener('touchstart', onTouchStart, { passive: false })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    el.addEventListener('touchend', onTouchEnd)
    el.addEventListener('touchcancel', onTouchEnd)
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('mousemove', onMouseMove)
    el.addEventListener('gesturestart', onGestureStart as EventListener, { passive: false })
    el.addEventListener('gesturechange', onGestureChange as EventListener, { passive: false })
    el.addEventListener('gestureend', onGestureEnd as EventListener)

    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchEnd)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('mousemove', onMouseMove)
      el.removeEventListener('gesturestart', onGestureStart as EventListener)
      el.removeEventListener('gesturechange', onGestureChange as EventListener)
      el.removeEventListener('gestureend', onGestureEnd as EventListener)
    }
  }, [])

  const plotW = Math.max(1, svgW - PAD_LEFT - PAD_RIGHT)
  const plotH = Math.max(1, SVG_H - PAD_TOP - PAD_BOTTOM)

  const realPath = useMemo(() => {
    const pw = Math.max(1, svgW - PAD_LEFT - PAD_RIGHT)
    const ph = Math.max(1, SVG_H - PAD_TOP - PAD_BOTTOM)
    const lxp = (t: number) => PAD_LEFT + ((t - tMin) / (tMax - tMin)) * pw
    const lyp = (temp: number) => PAD_TOP + (1 - (temp - yMin) / (yMax - yMin)) * ph
    const pts = puntosEfFilt
    if (pts.length < 2) return ''
    // Subtrazo nuevo (M) si entre dos puntos consecutivos hay un hueco > 10 min o el tiempo
    // retrocede (salto de reloj del equipo tras reanudar): evita unirlos con una recta falsa.
    // Solo dibujo; los datos del store/snapshot no se tocan. Vale también en modo snapshot.
    return pts.map((p, i) => {
      const corte = i === 0 || p.t - pts[i - 1].t > MAX_HUECO_REAL_MS || p.t < pts[i - 1].t
      return `${corte ? 'M' : 'L'}${lxp(p.t).toFixed(1)},${lyp(p.temp).toFixed(1)}`
    }).join(' ')
  }, [puntosEfFilt, tMin, tMax, yMin, yMax, svgW])

  const teoPath = useMemo(() => {
    if (!hayTeoricoEf) return ''
    const pw = Math.max(1, svgW - PAD_LEFT - PAD_RIGHT)
    const ph = Math.max(1, SVG_H - PAD_TOP - PAD_BOTTOM)
    const lxp = (t: number) => PAD_LEFT + ((t - tMin) / (tMax - tMin)) * pw
    const lyp = (temp: number) => PAD_TOP + (1 - (temp - yMin) / (yMax - yMin)) * ph
    return teoricoEf!.map((p, i) => `${i === 0 ? 'M' : 'L'}${lxp(p.t).toFixed(1)},${lyp(p.temp).toFixed(1)}`).join(' ')
  }, [hayTeoricoEf, teoricoEf, tMin, tMax, yMin, yMax, svgW])

  // Tramo reconstruido (naranja punteado): donde falta dato real y hay teórica.
  // 1) antes del primer punto real; 2) en cada hueco que realPath deja cortado.
  const reconstruidoPath = useMemo(() => {
    if (!hayTeoricoEf || puntosEfFilt.length === 0) return ''
    const pw = Math.max(1, svgW - PAD_LEFT - PAD_RIGHT)
    const ph = Math.max(1, SVG_H - PAD_TOP - PAD_BOTTOM)
    const lxp = (t: number) => PAD_LEFT + ((t - tMin) / (tMax - tMin)) * pw
    const lyp = (temp: number) => PAD_TOP + (1 - (temp - yMin) / (yMax - yMin)) * ph
    const trazo = (pts: PuntoCurva[]) => pts.length < 2 ? '' :
      pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${lxp(p.t).toFixed(1)},${lyp(p.temp).toFixed(1)}`).join(' ')

    // Inicio: teórica hasta el primer punto real, con cierre interpolado
    const primerRealT = puntosEfFilt[0].t
    const inicio = teoricoEf!.filter(p => p.t <= primerRealT)
    const ultimo = inicio[inicio.length - 1]
    if (ultimo && ultimo.t < primerRealT) inicio.push({ t: primerRealT, temp: interpolarTemp(teoricoEf!, primerRealT) })
    const tramos = [trazo(inicio)]

    // Huecos internos: de un extremo real al otro, pasando por los nodos teóricos del medio
    for (let i = 1; i < puntosEfFilt.length; i++) {
      const a = puntosEfFilt[i - 1]
      const b = puntosEfFilt[i]
      if (b.t - a.t <= MAX_HUECO_REAL_MS) continue
      const medio = teoricoEf!.filter(p => p.t > a.t && p.t < b.t)
      tramos.push(trazo([a, ...medio, b]))
    }
    return tramos.filter(Boolean).join(' ')
  }, [hayTeoricoEf, teoricoEf, puntosEfFilt, tMin, tMax, yMin, yMax, svgW])

  // Ticks eje Y: en vista completa, solo nodos teóricos (como antes del zoom).
  // Con zoom activo, grilla completa de valores redondos para leer y comparar desvíos.
  const yTicks = useMemo(() => {
    if (!vista) {
      const nodeTemps = hayTeoricoEf
        ? [...new Set(teoricoEf!.filter(p => !p.ancla).map(p => Math.round(p.temp)))]
        : []
      const all = [Math.round(yMin), ...nodeTemps, Math.round(yMax)]
      const sorted = [...new Set(all)].sort((a, b) => a - b)
      const deduped: number[] = []
      for (const v of sorted) {
        if (deduped.length === 0 || v - deduped[deduped.length - 1] >= 15) deduped.push(v)
      }
      return deduped
    }
    return ticksRedondos(yMin, yMax, 6)
  }, [vista, hayTeoricoEf, teoricoEf, yMin, yMax])
  const xTicks = useMemo(() => ticksTiempo(tMin, tMax, 5, t0), [tMin, tMax, t0])

  const xp = (t: number) => PAD_LEFT + ((t - tMin) / (tMax - tMin)) * plotW
  const yp = (temp: number) => PAD_TOP + (1 - (temp - yMin) / (yMax - yMin)) * plotH

  const ultimoPuntoT = puntosEfFilt.length > 0 ? puntosEfFilt[puntosEfFilt.length - 1].t : undefined
  const tAhoraBase = xAhoraEf !== undefined ? t0 + xAhoraEf * 60000 : undefined
  const tAhora = tAhoraBase !== undefined && ultimoPuntoT !== undefined
    ? Math.max(tAhoraBase, ultimoPuntoT)
    : (tAhoraBase ?? ultimoPuntoT)
  const xNow = tAhora !== undefined
    ? (() => { const x = xp(tAhora); return x >= PAD_LEFT && x <= PAD_LEFT + plotW ? x : null })()
    : null

  // Cartel del cursor: real y teórica interpoladas en el instante tocado; fuera del rango de cada curva, null
  const tooltip = useMemo(() => {
    if (cursorT === null || puntosEfFilt.length < 1) return null
    const realOk = cursorT >= puntosEfFilt[0].t && cursorT <= puntosEfFilt[puntosEfFilt.length - 1].t
    const real = realOk ? interpolarTemp(puntosEfFilt, cursorT) : null
    const teoOk = hayTeoricoEf && cursorT >= teoricoEf![0].t && cursorT <= teoricoEf![teoricoEf!.length - 1].t
    const teo = teoOk ? interpolarTemp(teoricoEf!, cursorT) : null
    return { t: cursorT, relMs: cursorT - t0, real, teo }
  }, [cursorT, puntosEfFilt, hayTeoricoEf, teoricoEf, t0])

  // Toque: pone el cursor en ese instante (inversa de xp con la vista actual)
  const handleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() - gestoRecienteRef.current < 400) return
    const el = containerRef.current
    if (!el) return
    const x = e.clientX - el.getBoundingClientRect().left
    if (x < PAD_LEFT || x > PAD_LEFT + plotW) return
    setCursorT(tMin + ((x - PAD_LEFT) / plotW) * (tMax - tMin))
  }

  // x del cursor; fuera de la vista (por pan/zoom) no se dibuja línea ni cartel, pero el estado se conserva
  const xCursor = tooltip ? xp(tooltip.t) : null
  const cursorVisible = xCursor !== null && xCursor >= PAD_LEFT && xCursor <= PAD_LEFT + plotW

  const sinDatos = puntosEfFilt.length === 0 && !hayTeoricoEf
  // El arranque en caliente no es un nodo del programa: sin círculo ni etiqueta
  const teoNodes = hayTeoricoEf ? teoricoEf!.filter(p => !p.ancla) : []
  const clipId = `plot-${uid}`

  return (
    <div>
      <div className="flex justify-between items-center mb-2">
        <span className="text-xs text-neutral-400 uppercase tracking-wider">
          {modoSnapshot ? 'Curva (última cocción)' : 'Curva'}
        </span>
        {hayTeoricoEf && (
          <div className="flex gap-3 text-xs">
            <span className="flex items-center gap-1">
              <span className="inline-block w-4 h-[2px] rounded" style={{ background: '#FF6B35' }} />
              <span className="text-neutral-400">Real</span>
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block w-4 h-0" style={{ borderTop: '2px dashed #64B5F6' }} />
              <span className="text-neutral-400">Teórica</span>
            </span>
            {reconstruidoPath && (
              <span className="flex items-center gap-1">
                <span className="inline-block w-4 h-0" style={{ borderTop: '2px dashed #FF6B35' }} />
                <span className="text-neutral-400">Sin datos</span>
              </span>
            )}
          </div>
        )}
      </div>
      <div
        ref={containerRef}
        className="relative w-full cursor-pointer select-none"
        style={{ height: SVG_H, touchAction: 'none' }}
        onClick={handleClick}
      >
        {sinDatos ? (
          <div className="flex items-center justify-center text-neutral-500 text-sm" style={{ height: SVG_H }}>
            Sin datos aún
          </div>
        ) : (
          <>
            {vista && (
              <button
                onClick={(e) => { e.stopPropagation(); setVista(null) }}
                // Abajo a la derecha, sobre el eje de tiempo: arriba tapaba el final de una curva que sube
                className="absolute right-2 z-10 text-[10px] px-2 py-1 rounded bg-neutral-800/90 border border-neutral-700 text-neutral-300"
                style={{ bottom: PAD_BOTTOM + 4 }}
              >
                ↺ Ver todo
              </button>
            )}
            <svg width={svgW} height={SVG_H} style={{ display: 'block' }}>
              <defs>
                <clipPath id={clipId}>
                  <rect x={PAD_LEFT} y={PAD_TOP} width={plotW} height={plotH} />
                </clipPath>
              </defs>

              {teoNodes.map((node, i) => {
                const x = xp(node.t)
                if (x < PAD_LEFT - 1 || x > PAD_LEFT + plotW + 1) return null
                return (
                  <line key={`vg${i}`}
                    x1={x} y1={PAD_TOP} x2={x} y2={PAD_TOP + plotH}
                    stroke="#888888" strokeWidth={1} opacity={0.25}
                  />
                )
              })}

              {!vista && (() => {
                const seen: number[] = []
                return teoNodes.map((node, i) => {
                  const x = xp(node.t)
                  if (x < PAD_LEFT || x > PAD_LEFT + plotW) return null
                  if (seen.some(sx => Math.abs(sx - x) < 32)) return null
                  seen.push(x)
                  return (
                    <text key={`xl${i}`} x={x} y={PAD_TOP + plotH + 15}
                      fill="#888888" fontSize={8} textAnchor="middle" opacity={0.8}>
                      {formatHoraRelRedondeado(node.t - t0)}
                    </text>
                  )
                })
              })()}

              {vista && xTicks.map((t, i) => {
                const x = xp(t)
                if (x < PAD_LEFT - 1 || x > PAD_LEFT + plotW + 1) return null
                return (
                  <g key={`xt${i}`}>
                    <line x1={x} y1={PAD_TOP} x2={x} y2={PAD_TOP + plotH}
                      stroke="#888888" strokeWidth={1} opacity={0.1} />
                    <text x={x} y={PAD_TOP + plotH + 15}
                      fill="#888888" fontSize={8} textAnchor="middle" opacity={0.8}>
                      {formatHoraRel(t - t0)}
                    </text>
                  </g>
                )
              })}

              {yTicks.map((temp, i) => {
                const y = yp(temp)
                if (y < PAD_TOP - 2 || y > PAD_TOP + plotH + 2) return null
                return (
                  <g key={`yt${i}`}>
                    <line x1={PAD_LEFT} y1={y} x2={PAD_LEFT + plotW} y2={y}
                      stroke="#888888" strokeWidth={1} opacity={0.12} />
                    <text x={PAD_LEFT - 5} y={y + 4} fill="#888888" fontSize={8} textAnchor="end" opacity={0.8}>
                      {temp}°
                    </text>
                  </g>
                )
              })}

              {teoPath && (
                <path d={teoPath} stroke="#64B5F6" strokeWidth={1.5} strokeDasharray="5,4"
                  fill="none" clipPath={`url(#${clipId})`} />
              )}

              {teoNodes.map((node, i) => {
                const x = xp(node.t)
                const y = yp(node.temp)
                if (x < PAD_LEFT - 6 || x > PAD_LEFT + plotW + 6) return null
                if (y < PAD_TOP - 6 || y > PAD_TOP + plotH + 6) return null
                return (
                  <circle key={`tc${i}`} cx={x} cy={y} r={3}
                    stroke="#64B5F6" strokeWidth={1} fill="#1a1a1a" />
                )
              })}

              {reconstruidoPath && (
                <path d={reconstruidoPath} stroke="#FF6B35" strokeWidth={1.5} strokeDasharray="5,4"
                  fill="none" clipPath={`url(#${clipId})`} />
              )}

              {realPath && (
                <path d={realPath} stroke="#FF6B35" strokeWidth={2}
                  fill="none" clipPath={`url(#${clipId})`} />
              )}

              {xNow !== null && (
                <line x1={xNow} y1={PAD_TOP} x2={xNow} y2={PAD_TOP + plotH}
                  stroke="#4CAF50" strokeWidth={1.5} opacity={0.65} />
              )}

              {tooltip && cursorVisible && xCursor !== null && (
                <>
                  <line x1={xCursor} y1={PAD_TOP} x2={xCursor} y2={PAD_TOP + plotH}
                    stroke="#e5e5e5" strokeWidth={1} opacity={0.7} strokeDasharray="3,3" />
                  {tooltip.real !== null && yp(tooltip.real) >= PAD_TOP && yp(tooltip.real) <= PAD_TOP + plotH && (
                    <circle cx={xCursor} cy={yp(tooltip.real)} r={3} fill="#FF6B35" />
                  )}
                  {tooltip.teo !== null && yp(tooltip.teo) >= PAD_TOP && yp(tooltip.teo) <= PAD_TOP + plotH && (
                    <circle cx={xCursor} cy={yp(tooltip.teo)} r={3} fill="#64B5F6" />
                  )}
                </>
              )}
            </svg>

            {tooltip && cursorVisible && xCursor !== null && (
              <div
                className="absolute top-8 bg-neutral-800/95 border border-neutral-700 rounded-lg px-3 py-2 text-xs pointer-events-none"
                style={{ left: Math.max(PAD_LEFT, Math.min(svgW - 130, xCursor - 55)) }}
              >
                <div className="flex items-center justify-between gap-3 mb-1">
                  <span className="text-neutral-500 font-bold tracking-wider">{formatHoraRelSeg(tooltip.relMs)}</span>
                  <button
                    onClick={(e) => { e.stopPropagation(); setCursorT(null) }}
                    className="pointer-events-auto text-neutral-400 px-1 leading-none"
                    aria-label="Cerrar cursor"
                  >
                    ✕
                  </button>
                </div>
                <div className="text-orange-400">Real: {tooltip.real !== null ? `${Math.round(tooltip.real)}°C` : '—'}</div>
                {tooltip.teo !== null && (
                  <div className="text-blue-300">Teórica: {tooltip.teo.toFixed(1)}°C</div>
                )}
                {tooltip.real !== null && tooltip.teo !== null && (
                  <div className={`font-semibold ${tooltip.real - tooltip.teo >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                    Δ {tooltip.real - tooltip.teo >= 0 ? '+' : ''}{(tooltip.real - tooltip.teo).toFixed(1)}°C
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
