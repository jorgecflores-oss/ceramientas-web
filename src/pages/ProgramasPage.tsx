import { useEffect, useRef, useState } from 'react'
import { useHornoStore } from '../store/hornoStore'
import { SelectorHorno } from '../components/SelectorHorno'
import { fetchProgramasOnce, postComando, postPrograma, deletePrograma, postProgramado, postHora } from '../services/hornoService'
import { publicarComando } from '../services/mqttService'
import { STORAGE_KEYS } from '../utils/constants'
import { esProgramaActivo, esProcesoActivo } from '../types/horno'
import { feedbackBoton } from '../utils/feedback'
import { resguardarCurvaAnterior } from '../utils/completarCurva'
import { useGuardaHorneada, MSG_HORNEADA_EN_CURSO, MSG_PROGRAMA_EN_MARCHA } from '../utils/guardaHorneada'
import {
  CURVAS_CONO, conosDeCurva, conoDeTemperatura, tempDeCono, buscarCono, leerCurvaCono, guardarCurvaCono,
  type CurvaCono,
} from '../utils/conos'
import type { Programa, Paso } from '../types/horno'
import {
  pasoActivo, pasosEfectivos, duracionTotal, duracionMinutos,
  resolverInicio, inicioValido, formatearDiaHora, mensajeErrorProgramado,
} from '../utils/programado'

const tieneActivos = (prog: Programa) => Array.isArray(prog?.pasos) && prog.pasos.some(p => p != null && pasoActivo(p))

// Signo de la rampa según la dirección de temperatura respecto del paso anterior:
// sube → positiva, baja → negativa. Misma regla que normalizarSignosPasos del firmware.
// Temperatura igual, temperatura 0 (paso fin) o velocidad 0: sin cambio. El paso 0 no se toca.
function normalizarSignosRampa(pasos: Paso[]): Paso[] {
  return pasos.map((paso, i) => {
    if (i === 0 || paso.velocidad === 0 || paso.temperatura === 0) return paso
    const anterior = pasos[i - 1]
    const sube = paso.temperatura > anterior.temperatura
    const baja = paso.temperatura < anterior.temperatura
    if ((sube && paso.velocidad < 0) || (baja && paso.velocidad > 0)) {
      return { ...paso, velocidad: -paso.velocidad }
    }
    return paso
  })
}

const formatVel = (v: number) => `${(v / 10).toFixed(1)}°C/min`

const PREGUNTA_GUARDAR_OFFLINE = 'Sin respuesta reciente del horno. Si hay una horneada en curso, guardar puede cambiarle el programa a mitad de la cocción. ¿Guardar igual?'
// Borrar no toca la RAM, pero borrar el programa en marcha impide reanudarlo tras un corte de luz
const MSG_BORRAR_EN_CURSO = 'Hay una horneada en curso. No se pueden borrar programas ahora. Esperá a que termine.'
const PREGUNTA_BORRAR_OFFLINE = 'Sin respuesta reciente del horno. Si hay una horneada en curso con este programa y se corta la luz, no se va a poder reanudar. ¿Borrar igual?'
const MSG_PROGRAMAR_OCUPADO = 'El horno está en uso. Detené la horneada antes de programar.'

// Traduce el error de postPrograma a un mensaje real para el usuario.
// "nombre requerido" con nombre válido (1–19 chars) = firmware ≤ 3.6.0 con bug de extractStr en /req MQTT.
function mensajeErrorGuardado(msg: string, nombre: string): string {
  const nombreValido = nombre.length > 0 && nombre.length <= 19
  if (nombreValido && msg.toLowerCase().includes('nombre requerido')) {
    return 'El horno no entendió el pedido remoto. Su firmware es anterior a la última versión. Actualizá el firmware o conectate a la red local.'
  }
  if (msg.includes('MQTT no conectado') || msg.includes('Timeout MQTT request') || msg.includes('Sin password guardada')) {
    return 'Sin conexión con el horno. Verificá que esté encendido y con wifi.'
  }
  return msg
}

// Reemplaza al input Temp cuando el paso está en modo cono. Solo UI: lo que se guarda son grados.
// Si la temperatura no coincide exacto con un cono queda en "Cono…" y no se toca hasta elegir.
function SelectorCono({ temperatura, curva, onElegir, onFocus }: {
  temperatura: number; curva: CurvaCono; onElegir: (temp: number) => void; onFocus?: () => void
}) {
  const conos = conosDeCurva(curva)
  return (
    <select
      value={conoDeTemperatura(temperatura, curva) ?? ''}
      onChange={e => {
        const elegido = conos.find(c => c.cono === e.target.value)
        if (elegido) onElegir(elegido.temp)
      }}
      onFocus={onFocus}
      className="flex-1 min-w-0 px-1 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
    >
      <option value="">Cono…</option>
      {conos.map(c => (
        <option key={c.cono} value={c.cono}>{`${c.cono} · ${c.temp}°`}</option>
      ))}
    </select>
  )
}

// Aclaración bajo los pasos: elegir la curva de calentamiento de los conos Orton.
function NotaCono({ curva, onCambiar }: { curva: CurvaCono; onCambiar: (c: CurvaCono) => void }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
      <span>Conos Orton a</span>
      <select
        value={curva}
        onChange={e => onCambiar(Number(e.target.value) as CurvaCono)}
        aria-label="Curva de calentamiento de los conos Orton"
        className="px-1 py-0.5 bg-neutral-800 border border-neutral-700 rounded text-white text-xs focus:border-orange-500 focus:outline-none"
      >
        {CURVAS_CONO.map(c => (
          <option key={c} value={c}>{c === 150 ? `${c} °C/h (estándar)` : `${c} °C/h`}</option>
        ))}
      </select>
      <span>Equivalencia aproximada.</span>
    </div>
  )
}

export function ProgramasPage() {
  const horno = useHornoStore(s => s.hornoActivo)
  const programas = useHornoStore(s => s.programas)
  const setProgramas = useHornoStore(s => s.setProgramas)
  const setEstado = useHornoStore(s => s.setEstado)
  // programadoInicio sale del hook: el del store queda congelado fuera de la pantalla Horno
  const {
    enCurso, guardaSelectiva, programadoInicio, leer, anotarProgramado, puedeEscribir, puedeEscribirPrograma,
  } = useGuardaHorneada(horno?.hornoId)
  // Crear va a un slot libre: nunca es el programa en marcha
  const puedeCrear = !enCurso || guardaSelectiva
  // Inicio programado: el firmware sin soporte no manda pi/programadoInicio
  const soporteProgramado = useHornoStore(s => horno ? s.estados[horno.hornoId]?.programadoInicio !== undefined : false)
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState('')
  const [reintento, setReintento] = useState(0)
  // true mientras se baja la curva de la horneada anterior antes de ejecutar o programar
  const [resguardando, setResguardando] = useState(false)
  const resguardandoRef = useRef(false)

  async function resguardar(hornoId: string): Promise<boolean> {
    if (resguardandoRef.current) return false
    resguardandoRef.current = true
    setResguardando(true)
    try {
      return await resguardarCurvaAnterior(hornoId, () => leer().estado)
    } finally {
      resguardandoRef.current = false
      setResguardando(false)
    }
  }

  // Confirmación borrar
  const [confirmarBorrar, setConfirmarBorrar] = useState<number | null>(null)

  // Modal edición pasos (solo programas custom idx >= 4)
  const [editPasos, setEditPasos] = useState<{ idx: number; nombre: string; pasos: Paso[]; velTexto: string[]; conoModo: boolean[] } | null>(null)
  const [ultimoPasoFocus, setUltimoPasoFocus] = useState<number | null>(null)
  const [guardandoPasos, setGuardandoPasos] = useState(false)

  // Modal nuevo programa
  const [nuevoPrograma, setNuevoPrograma] = useState<{ nombre: string; pasos: Paso[]; velTexto: string[]; conoModo: boolean[] } | null>(null)
  const [guardandoNuevo, setGuardandoNuevo] = useState(false)

  // Modal inicio programado. paso 'riesgo' = el horno pidió aceptación (sin Seguridad Extra)
  const [programar, setProgramar] = useState<{ idx: number; nombre: string; hora: string; paso: 'hora' | 'riesgo'; entiendo: boolean } | null>(null)
  const [enviandoProg, setEnviandoProg] = useState(false)
  // ms de arranque que mostró el último render del modal (para detectar cambio de día al confirmar)
  const msMostradoRef = useRef<number | null>(null)

  // Curva de los conos Orton (°C/h). Defecto 150; se recuerda la última elegida.
  const [curvaCono, setCurvaCono] = useState<CurvaCono>(leerCurvaCono)

  // Al cambiar de curva, los pasos en modo cono siguen al mismo cono con la temperatura de la curva nueva.
  function cambiarCurvaCono(nueva: CurvaCono) {
    if (nueva === curvaCono) return
    const anterior = curvaCono
    const remapear = (pasos: Paso[], conoModo: boolean[]) => pasos.map((paso, i) => {
      if (!conoModo[i]) return paso
      const cono = conoDeTemperatura(paso.temperatura, anterior)
      const temp = cono !== null ? tempDeCono(cono, nueva) : null
      return temp !== null ? { ...paso, temperatura: temp } : paso
    })
    setCurvaCono(nueva)
    guardarCurvaCono(nueva)
    setEditPasos(e => e ? { ...e, pasos: remapear(e.pasos, e.conoModo) } : e)
    setNuevoPrograma(n => n ? { ...n, pasos: remapear(n.pasos, n.conoModo) } : n)
  }

  useEffect(() => {
    if (!horno?.hornoId) return
    setCargando(true)
    setError('')
    fetchProgramasOnce(horno.hornoId)
      .then(p => setProgramas(p))
      .catch(() => setError('No se pudieron cargar los programas. Verificá la conexión con el horno.'))
      .finally(() => setCargando(false))
  }, [horno?.hornoId, setProgramas, reintento])

  function slotLibre(): number | null {
    for (let i = 4; i <= 43; i++) {
      if (!programas[i] || !tieneActivos(programas[i])) return i
    }
    return null
  }

  function actualizarLocal(idx: number, cambios: Partial<Programa>) {
    const nuevos = programas.map((p, i) => i === idx ? { ...p, ...cambios } : p)
    setProgramas(nuevos)
    if (horno?.hornoId) {
      localStorage.setItem(STORAGE_KEYS.PROGRAMAS_CACHE(horno.hornoId), JSON.stringify(nuevos))
    }
  }

  // Guarda al click de guardar y borrar: misma regla que los botones, con el estado de este momento
  function puedeModificar(idx: number, preguntaOffline: string, msgEnCurso: string): boolean {
    return puedeEscribir(
      preguntaOffline,
      guardaSelectiva ? MSG_PROGRAMA_EN_MARCHA : msgEnCurso,
      () => !puedeEscribirPrograma(idx),
    )
  }

  async function ejecutar(idx: number) {
    if (!horno) return
    // Firmware 3.6.7+ IGNORA "ejecutar" con horneada de programa en marcha (directo==0; Conexión Directa no, por eso esProgramaActivo y no esProcesoActivo) (antes reiniciaba reloj y temp_inicio):
    // hay que detener primero; firmware anterior no lo ignora. Se lee el estado vivo (useGuardaHorneada).
    // Con proceso activo no se publica nada ni se toca ULTIMO_PROG. Con LED Offline no se sabe
    // qué está haciendo el horno: se pregunta antes de enviar.
    const { estado, programadoInicio: agendado, conexion } = leer()
    if (esProgramaActivo(estado)) {
      alert('Hay una horneada en curso. Para ejecutar otro programa, detené primero la horneada.')
      return
    }
    if (agendado > 0) {
      if (!confirm('Hay un inicio programado. Si ejecutás ahora, se cancela. ¿Seguir?')) return
    }
    if (conexion === 'offline') {
      if (!confirm('Sin respuesta reciente del horno. Si hay una horneada en curso, el horno ignora el comando. ¿Enviar igual?')) return
    }
    if (!(await resguardar(horno.hornoId))) return
    // La bajada puede tardar: la horneada pudo arrancar desde el tablero mientras tanto
    if (esProgramaActivo(leer().estado)) {
      alert('Hay una horneada en curso. Para ejecutar otro programa, detené primero la horneada.')
      return
    }
    feedbackBoton()
    localStorage.setItem(STORAGE_KEYS.ULTIMO_PROG(horno.hornoId), String(idx))
    const ok = publicarComando(horno.hornoId, `ejecutar:${idx}`)
    if (!ok) {
      try {
        await postComando(horno.hornoId, `ejecutar:${idx}`)
      } catch {
        alert('Error ejecutando programa')
      }
    }
  }

  // Mientras el modal está abierto, re-render cada 15 s para que hoy / muy cerca / mañana no queden viejos
  const [, setTickProg] = useState(0)
  const modalProgAbierto = programar !== null
  useEffect(() => {
    if (!modalProgAbierto) return
    const id = setInterval(() => setTickProg(n => n + 1), 15_000)
    return () => clearInterval(id)
  }, [modalProgAbierto])

  function mismoDiaCalendario(a: number, b: number): boolean {
    const da = new Date(a)
    const db = new Date(b)
    return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
  }

  async function abrirProgramar(idx: number, nombre: string) {
    if (!horno) return
    if (esProcesoActivo(leer().estado)) {
      alert(MSG_PROGRAMAR_OCUPADO)
      return
    }
    if (!(await resguardar(horno.hornoId))) return
    if (esProcesoActivo(leer().estado)) {
      alert(MSG_PROGRAMAR_OCUPADO)
      return
    }
    setProgramar({ idx, nombre, hora: '', paso: 'hora', entiendo: false })
  }

  async function enviarProgramado(acepta: boolean) {
    if (!horno || !programar || !programar.hora) return
    const hornoId = horno.hornoId
    const { idx } = programar
    // La horneada pudo arrancar desde el tablero con el modal abierto (el equipo cancelaría la agenda)
    if (esProcesoActivo(leer().estado)) {
      alert(MSG_PROGRAMAR_OCUPADO)
      return
    }
    // Se recalcula al confirmar: el modal pudo quedar abierto un rato
    const res = resolverInicio(programar.hora)
    if ('error' in res) { alert(mensajeErrorProgramado(res.error)); return }
    const ms = res.ms
    if (!inicioValido(ms)) { alert(mensajeErrorProgramado('inicio_fuera_de_rango')); return }
    // Si el día calendario cambió respecto de lo que vio el usuario, que lo confirme de nuevo
    const mostrado = msMostradoRef.current
    if (mostrado !== null && !mismoDiaCalendario(mostrado, ms)) {
      alert('La hora cambió de día. Revisá y confirmá de nuevo.')
      return
    }
    const epoch = Math.floor(ms / 1000)
    setEnviandoProg(true)
    try {
      try {
        await postProgramado(hornoId, idx, epoch, acepta)
      } catch (e) {
        if (!(e instanceof Error) || e.message !== 'sin_hora') throw e
        // El horno no tiene hora: mandarle la del celular y reintentar una sola vez
        await postHora(hornoId, Math.floor(Date.now() / 1000))
        await postProgramado(hornoId, idx, epoch, acepta)
      }
      localStorage.setItem(STORAGE_KEYS.ULTIMO_PROG(hornoId), String(idx))
      const estadoActual = useHornoStore.getState().estados[hornoId]
      if (estadoActual) setEstado({ ...estadoActual, programadoInicio: epoch, programadoIdx: idx })
      anotarProgramado(epoch)
      feedbackBoton()
      setProgramar(null)
      alert(`Programado: ${formatearDiaHora(ms)}. Lo ves y lo cancelás en la pantalla Horno.`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Error programando el inicio'
      if (msg === 'requiere_aceptacion') {
        // No es error: el equipo no tiene Seguridad Extra y pide aceptar el riesgo
        setProgramar(p => p ? { ...p, paso: 'riesgo', entiendo: false } : p)
        return
      }
      alert(mensajeErrorProgramado(msg))
    } finally {
      setEnviandoProg(false)
    }
  }

  async function borrarPrograma(idx: number) {
    if (!horno?.hornoId) return
    if (!puedeModificar(idx, PREGUNTA_BORRAR_OFFLINE, MSG_BORRAR_EN_CURSO)) {
      setConfirmarBorrar(null)
      return
    }
    feedbackBoton()
    try {
      await deletePrograma(horno.hornoId, idx)
      const largo = programas[idx]?.pasos.length ?? 6
      const vacio: Programa = { nombre: '', tipo: 0, tempFinal: 0, pasos: Array.from({ length: largo }, () => ({ velocidad: 0, temperatura: 0, tiempo: 0 })) }
      actualizarLocal(idx, vacio)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Error borrando programa'
      alert(msg)
    } finally {
      setConfirmarBorrar(null)
    }
  }

  async function guardarPasos() {
    if (!editPasos || !horno?.hornoId) return
    const nombre = editPasos.nombre.trim()
    if (!nombre) { alert('El nombre no puede estar vacío'); return }
    const activos = editPasos.pasos.filter(pasoActivo)
    const invalido = activos.find(p => p.temperatura < 30 || p.temperatura > 1260)
    if (invalido) {
      alert(`Temperatura inválida: ${invalido.temperatura}°C (rango 30–1260°C)`)
      return
    }
    if (!puedeModificar(editPasos.idx, PREGUNTA_GUARDAR_OFFLINE, MSG_HORNEADA_EN_CURSO)) return
    feedbackBoton()
    setGuardandoPasos(true)
    try {
      const pasosNormalizados = normalizarSignosRampa(editPasos.pasos)
      await postPrograma(horno.hornoId, editPasos.idx, { nombre, pasos: pasosNormalizados })
      const tempFinal = [...pasosNormalizados].reverse().find(p => p.temperatura > 0)?.temperatura ?? 0
      actualizarLocal(editPasos.idx, { nombre, pasos: pasosNormalizados, tempFinal })
      setEditPasos(null)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Error guardando pasos'
      alert(mensajeErrorGuardado(msg, nombre))
    } finally {
      setGuardandoPasos(false)
    }
  }

  function editarNuevoPaso(pasoIdx: number, campo: keyof Paso, rawValor: string) {
    if (!nuevoPrograma) return
    const valor = parseFloat(rawValor)
    const num = isNaN(valor) ? 0 : (campo === 'velocidad' ? valor : Math.round(valor))
    const nuevoPaso: Paso = { ...nuevoPrograma.pasos[pasoIdx], [campo]: num }
    setNuevoPrograma({ ...nuevoPrograma, pasos: nuevoPrograma.pasos.map((p, i) => i === pasoIdx ? nuevoPaso : p) })
  }

  function editarVelocidadTextoNuevo(pasoIdx: number, rawTexto: string) {
    if (!nuevoPrograma) return
    const normalizado = rawTexto.replace(',', '.')
    const valor = parseFloat(normalizado)
    const nuevosPasos = nuevoPrograma.pasos.map((p, i) =>
      i === pasoIdx ? { ...p, velocidad: isNaN(valor) ? p.velocidad : valor } : p
    )
    const nuevosTextos = nuevoPrograma.velTexto.map((t, i) => i === pasoIdx ? rawTexto : t)
    setNuevoPrograma({ ...nuevoPrograma, pasos: nuevosPasos, velTexto: nuevosTextos })
  }

  function agregarNuevoPaso() {
    if (!nuevoPrograma || nuevoPrograma.pasos.length >= 6) return
    const ultimo = nuevoPrograma.pasos[nuevoPrograma.pasos.length - 1]
    setNuevoPrograma({
      ...nuevoPrograma,
      pasos: [...nuevoPrograma.pasos, { velocidad: ultimo.velocidad, temperatura: 0, tiempo: 0 }],
      velTexto: [...nuevoPrograma.velTexto, ultimo.velocidad.toFixed(1)],
      conoModo: [...nuevoPrograma.conoModo, false],
    })
  }

  function quitarNuevoPaso(pasoIdx: number) {
    if (!nuevoPrograma || nuevoPrograma.pasos.length <= 1) return
    setNuevoPrograma({
      ...nuevoPrograma,
      pasos: nuevoPrograma.pasos.filter((_, i) => i !== pasoIdx),
      velTexto: nuevoPrograma.velTexto.filter((_, i) => i !== pasoIdx),
      conoModo: nuevoPrograma.conoModo.filter((_, i) => i !== pasoIdx),
    })
  }

  function alternarConoNuevo(pasoIdx: number) {
    if (!nuevoPrograma) return
    setNuevoPrograma({ ...nuevoPrograma, conoModo: nuevoPrograma.conoModo.map((m, i) => i === pasoIdx ? !m : m) })
  }

  async function guardarNuevo() {
    if (!nuevoPrograma || !horno?.hornoId) return
    const nombre = nuevoPrograma.nombre.trim()
    if (!nombre) { alert('El nombre no puede estar vacío'); return }
    const activosNuevo = nuevoPrograma.pasos.filter(pasoActivo)
    const invalidoNuevo = activosNuevo.find(p => p.temperatura < 30 || p.temperatura > 1260)
    if (invalidoNuevo) {
      alert(`Temperatura inválida: ${invalidoNuevo.temperatura}°C (rango 30–1260°C)`)
      return
    }
    const slot = slotLibre()
    if (slot === null) { alert('No hay slots disponibles (máximo 40 programas)'); return }
    if (!puedeModificar(slot, PREGUNTA_GUARDAR_OFFLINE, MSG_HORNEADA_EN_CURSO)) return
    const pasosParaFirmware = normalizarSignosRampa(nuevoPrograma.pasos.map(p => ({ ...p, velocidad: Math.round(p.velocidad * 10) })))
    feedbackBoton()
    setGuardandoNuevo(true)
    try {
      await postPrograma(horno.hornoId, slot, { nombre, pasos: pasosParaFirmware })
      const tempFinal = [...pasosParaFirmware].reverse().find(p => p.temperatura > 0)?.temperatura ?? 0
      actualizarLocal(slot, { nombre, pasos: pasosParaFirmware, tempFinal })
      setNuevoPrograma(null)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Error guardando programa'
      alert(mensajeErrorGuardado(msg, nombre))
    } finally {
      setGuardandoNuevo(false)
    }
  }

  function editarPaso(pasoIdx: number, campo: keyof Paso, rawValor: string) {
    if (!editPasos) return
    const valor = parseFloat(rawValor)
    const nuevoPaso = { ...editPasos.pasos[pasoIdx] }
    if (campo === 'velocidad') {
      nuevoPaso.velocidad = isNaN(valor) ? 0 : Math.round(valor * 10)
    } else {
      (nuevoPaso[campo] as number) = isNaN(valor) ? 0 : Math.round(valor)
    }
    const nuevosPasos = editPasos.pasos.map((p, i) => i === pasoIdx ? nuevoPaso : p)
    setEditPasos({ ...editPasos, pasos: nuevosPasos })
  }

  function editarVelocidadTexto(pasoIdx: number, rawTexto: string) {
    if (!editPasos) return
    const normalizado = rawTexto.replace(',', '.')
    const valor = parseFloat(normalizado)
    const nuevosPasos = editPasos.pasos.map((p, i) =>
      i === pasoIdx ? { ...p, velocidad: isNaN(valor) ? p.velocidad : Math.round(valor * 10) } : p
    )
    const nuevosTextos = editPasos.velTexto.map((t, i) => i === pasoIdx ? rawTexto : t)
    setEditPasos({ ...editPasos, pasos: nuevosPasos, velTexto: nuevosTextos })
  }

  function agregarPaso() {
    if (!editPasos) return
    const activos = editPasos.pasos.filter(pasoActivo).length
    if (activos >= 6) return
    const insertAt = (ultimoPasoFocus !== null && ultimoPasoFocus < activos) ? ultimoPasoFocus + 1 : activos
    const anterior = insertAt > 0 ? editPasos.pasos[insertAt - 1] : null
    const velDefault = anterior ? anterior.velocidad : 10
    const nuevoPaso: Paso = { velocidad: velDefault, temperatura: 0, tiempo: 0 }
    const nuevoTexto = (velDefault / 10).toFixed(1)
    const pasosActivos  = editPasos.pasos.slice(0, activos)
    const textosActivos = editPasos.velTexto.slice(0, activos)
    const conosActivos  = editPasos.conoModo.slice(0, activos)
    const pasosActivosNuevo  = [...pasosActivos.slice(0, insertAt), nuevoPaso, ...pasosActivos.slice(insertAt)]
    const textosActivosNuevo = [...textosActivos.slice(0, insertAt), nuevoTexto, ...textosActivos.slice(insertAt)]
    const conosActivosNuevo  = [...conosActivos.slice(0, insertAt), false, ...conosActivos.slice(insertAt)]
    const faltantes = 6 - pasosActivosNuevo.length
    const relleno: Paso[]        = Array.from({ length: faltantes }, () => ({ velocidad: 0, temperatura: 0, tiempo: 0 }))
    const rellenoTexto: string[] = Array.from({ length: faltantes }, () => '0.0')
    const rellenoCono: boolean[] = Array.from({ length: faltantes }, () => false)
    const nuevosPasos  = [...pasosActivosNuevo, ...relleno]
    const nuevosTextos = [...textosActivosNuevo, ...rellenoTexto]
    const nuevosConos  = [...conosActivosNuevo, ...rellenoCono]
    setEditPasos({ ...editPasos, pasos: nuevosPasos, velTexto: nuevosTextos, conoModo: nuevosConos })
    setUltimoPasoFocus(insertAt)
  }

  function quitarPaso(idx: number) {
    if (!editPasos) return
    const restantes = editPasos.pasos.filter((_, i) => i !== idx)
    const restantesTexto = editPasos.velTexto.filter((_, i) => i !== idx)
    const restantesCono = editPasos.conoModo.filter((_, i) => i !== idx)
    while (restantes.length < 6) {
      restantes.push({ velocidad: 0, temperatura: 0, tiempo: 0 })
      restantesTexto.push('0.0')
      restantesCono.push(false)
    }
    setEditPasos({ ...editPasos, pasos: restantes, velTexto: restantesTexto, conoModo: restantesCono })
  }

  function alternarCono(pasoIdx: number) {
    if (!editPasos) return
    setEditPasos({ ...editPasos, conoModo: editPasos.conoModo.map((m, i) => i === pasoIdx ? !m : m) })
  }

  const programasVisibles = programas
    .map((p, idx) => ({ ...p, idx }))
    .filter(p => p.idx >= 4 && tieneActivos(p))

  return (
    <div className="min-h-screen bg-neutral-950 text-white p-6 pb-24">
      <div className="max-w-md mx-auto">
        <header className="mb-6 flex justify-between items-start">
          <div>
            <p className="text-xs text-neutral-400 tracking-widest uppercase">ceramientas</p>
            <h1 className="text-2xl font-bold text-white mt-1">{horno?.nombre ?? '—'}</h1>
            {horno?.potencia && (
              <p className="text-sm text-neutral-400 mt-1">{horno.potencia} W</p>
            )}
          </div>
          <button
            onClick={() => {
              if (slotLibre() === null) { alert('No hay slots disponibles (máximo 40 programas)'); return }
              setNuevoPrograma({ nombre: '', pasos: [{ velocidad: 1, temperatura: 600, tiempo: 0 }], velTexto: ['1.0'], conoModo: [false] })
            }}
            disabled={!puedeCrear}
            className="px-4 py-2 bg-orange-500 hover:bg-orange-600 rounded-full text-sm font-semibold transition disabled:bg-neutral-800 disabled:text-neutral-500 disabled:cursor-not-allowed"
          >
            + Nuevo
          </button>
        </header>

        <SelectorHorno />

        {enCurso && (
          <p className="text-sm text-amber-400 bg-amber-500/10 border border-amber-500/40 rounded-lg px-3 py-2 mb-3">
            {guardaSelectiva
              ? 'Horneada en curso: podés crear y editar los demás programas, pero no el que se está ejecutando.'
              : 'Horneada en curso: podés ver los programas, pero no guardarlos ni borrarlos.'}
          </p>
        )}

        {resguardando && <p className="text-center text-xs text-neutral-400 mb-3">Bajando la curva de la horneada anterior…</p>}

        {cargando && <p className="text-center text-neutral-500 py-8">Cargando...</p>}
        {error && (
          <div className="text-center py-4">
            <p className="text-red-400 text-sm mb-3">{error}</p>
            <button
              onClick={() => setReintento(n => n + 1)}
              disabled={cargando}
              className="px-4 py-2 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50 rounded-lg text-sm transition"
            >
              Reintentar
            </button>
          </div>
        )}
        {!cargando && programasVisibles.length === 0 && (
          <p className="text-center text-neutral-500 py-8">Sin programas</p>
        )}

        <div className="space-y-3">
          {programasVisibles.map(p => {
            const tempFinalMostrar = p.tempFinal ?? p.pasos.filter(pasoActivo).slice(-1)[0]?.temperatura ?? 0

            return (
              <div key={p.idx} className="bg-neutral-900 rounded-xl p-4 border border-neutral-800">
                <div className="flex justify-between items-start mb-2">
                  <div className="flex-1 min-w-0 pr-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <h3 className="font-bold text-lg truncate min-w-0">{p.nombre}</h3>
                      <button
                        onClick={() => {
                        setEditPasos({
                          idx: p.idx,
                          nombre: p.nombre,
                          pasos: [...p.pasos],
                          velTexto: p.pasos.map(pp => (pp.velocidad / 10).toFixed(1)),
                          conoModo: p.pasos.map(() => false),
                        })
                        setUltimoPasoFocus(null)
                      }}
                        disabled={!puedeEscribirPrograma(p.idx)}
                        className="text-orange-500 hover:text-orange-400 transition shrink-0 disabled:text-neutral-600 disabled:cursor-not-allowed"
                        title="Editar programa"
                      >
                        ✎
                      </button>
                    </div>
                    <span className="inline-block px-2 py-0.5 text-xs rounded-full mt-1 bg-green-500/20 text-green-400">
                      {duracionTotal(pasosEfectivos(p))}
                    </span>
                  </div>

                  <div className="text-right shrink-0">
                    <p className="text-xs text-neutral-400">
                      Temp final <span className="text-orange-500 font-bold text-lg">{tempFinalMostrar}°C</span>
                    </p>
                    <button
                      onClick={() => setConfirmarBorrar(p.idx)}
                      disabled={!puedeEscribirPrograma(p.idx)}
                      className="text-neutral-500 hover:text-red-400 transition p-1 mt-1 disabled:text-neutral-600 disabled:grayscale disabled:opacity-40 disabled:cursor-not-allowed"
                      title="Borrar programa"
                    >
                      🗑
                    </button>
                  </div>
                </div>

                <div className="space-y-1 mb-3 mt-3 border-t border-neutral-800 pt-3">
                  {pasosEfectivos(p).filter(pasoActivo).map((paso, i) => {
                    const cono = buscarCono(paso.temperatura, curvaCono)
                    return (
                      <div key={i} className="text-sm flex gap-2 text-neutral-300">
                        <span className="text-orange-500 font-semibold w-6">P{i + 1}</span>
                        <span>↑ {formatVel(paso.velocidad)}</span>
                        <span>
                          → {paso.temperatura}°C
                          {cono !== null && <span className="text-xs text-neutral-500"> (cono {cono.cono} · {cono.curva}°/h)</span>}
                        </span>
                        {paso.tiempo > 0 && <span>⏱ {paso.tiempo}min</span>}
                      </div>
                    )
                  })}
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={() => ejecutar(p.idx)}
                    disabled={enCurso || resguardando}
                    className="flex-1 py-2 bg-orange-500/10 hover:bg-orange-500/20 border border-orange-500 rounded-lg text-orange-500 font-semibold transition active:scale-95 duration-75 disabled:bg-neutral-800 disabled:border-neutral-700 disabled:text-neutral-500 disabled:cursor-not-allowed disabled:active:scale-100"
                  >
                    <span className={enCurso ? 'grayscale opacity-50' : undefined}>🔥</span> Ejecutar
                  </button>
                  {soporteProgramado && (
                    <button
                      onClick={() => abrirProgramar(p.idx, p.nombre)}
                      disabled={enCurso || resguardando}
                      className="flex-1 py-2 border border-neutral-700 hover:bg-neutral-800 rounded-lg text-neutral-300 font-semibold transition active:scale-95 duration-75 disabled:bg-neutral-800 disabled:text-neutral-500 disabled:cursor-not-allowed disabled:active:scale-100"
                    >
                      <span className={enCurso ? 'grayscale opacity-50' : undefined}>⏰</span> Programar
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Modal inicio programado */}
      {programar !== null && (() => {
        const res = programar.hora ? resolverInicio(programar.hora) : null
        const muyCerca = res !== null && 'error' in res
        const inicioMs = res !== null && 'ms' in res ? res.ms : null
        const esManana = res !== null && 'ms' in res && res.manana
        const valido = inicioMs !== null && inicioValido(inicioMs)
        msMostradoRef.current = inicioMs
        const horaTxt = programar.hora
        const prog = programas[programar.idx]
        const pasos = prog ? pasosEfectivos(prog) : []
        return (
          <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-6">
            <div className="bg-neutral-900 rounded-2xl p-6 max-w-sm w-full border border-neutral-800">
              <h3 className="font-bold text-lg">Programar inicio</h3>
              <p className="text-sm text-neutral-400 mb-4 truncate">{programar.nombre}</p>

              {programar.paso === 'hora' ? (
                <>
                  <input
                    type="time"
                    value={programar.hora}
                    onChange={e => setProgramar({ ...programar, hora: e.target.value })}
                    className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-lg focus:border-orange-500 focus:outline-none mb-3"
                  />
                  {esManana && valido && (
                    <p className="text-sm font-semibold text-amber-400 bg-amber-500/10 border border-amber-500/40 rounded-lg px-3 py-2 mb-3">
                      Es para MAÑANA, no para hoy.
                    </p>
                  )}
                  {inicioMs !== null && valido && (
                    <div className="text-sm text-neutral-300 space-y-1 mb-3">
                      <p>Arranca: <span className="text-white font-semibold">{formatearDiaHora(inicioMs)}</span></p>
                      <p>
                        Fin estimado: <span className="text-white font-semibold">{formatearDiaHora(inicioMs + duracionMinutos(pasos) * 60_000)}</span>
                        {' '}({duracionTotal(pasos)})
                      </p>
                    </div>
                  )}
                  {muyCerca && (
                    <p className="text-sm text-red-400 mb-3">{mensajeErrorProgramado('muy_cerca')}</p>
                  )}
                  {inicioMs !== null && !valido && (
                    <p className="text-sm text-red-400 mb-3">{mensajeErrorProgramado('inicio_fuera_de_rango')}</p>
                  )}
                  {programadoInicio > 0 && (
                    <p className="text-sm text-amber-400 mb-3">
                      Ya hay un inicio programado ({formatearDiaHora(programadoInicio * 1000)}). Este lo reemplaza.
                    </p>
                  )}
                  <p className="text-xs text-neutral-500 mb-5">
                    Dejá el horno cargado y cerrado, con la termocupla colocada. En el equipo se cancela con UP+DOWN. Si no arranca, el aviso llega por ntfy.
                  </p>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setProgramar(null)}
                      disabled={enviandoProg}
                      className="flex-1 py-2.5 border border-neutral-700 rounded-xl text-neutral-400 text-sm hover:bg-neutral-800 transition"
                    >
                      Cancelar
                    </button>
                    <button
                      onClick={() => enviarProgramado(false)}
                      disabled={enviandoProg || !valido}
                      className="flex-1 py-2.5 bg-orange-500 hover:bg-orange-600 disabled:opacity-50 rounded-xl font-semibold transition active:scale-95 duration-75"
                    >
                      {enviandoProg ? 'Enviando...' : esManana ? `Programar para mañana ${horaTxt}` : 'Programar'}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {inicioMs !== null && (
                    <p className={`text-sm mb-3 ${esManana ? 'text-amber-400' : 'text-neutral-300'}`}>
                      Arranca:{' '}
                      <span className={esManana ? 'font-bold text-amber-300 uppercase' : 'text-white font-semibold'}>
                        {formatearDiaHora(inicioMs)}
                      </span>
                    </p>
                  )}
                  <p className="text-sm text-amber-400 mb-4">
                    Este equipo no tiene Seguridad Extra activada. Va a arrancar y calentar sin nadie presente. Si el contactor queda pegado, el equipo no puede cortar la energía.
                  </p>
                  <label className="flex items-center gap-2 text-sm text-neutral-300 mb-5">
                    <input
                      type="checkbox"
                      checked={programar.entiendo}
                      onChange={e => setProgramar({ ...programar, entiendo: e.target.checked })}
                      className="w-4 h-4 accent-orange-500"
                    />
                    Entiendo el riesgo
                  </label>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setProgramar(null)}
                      disabled={enviandoProg}
                      className="flex-1 py-2.5 border border-neutral-700 rounded-xl text-neutral-400 text-sm hover:bg-neutral-800 transition"
                    >
                      Cancelar
                    </button>
                    <button
                      onClick={() => enviarProgramado(true)}
                      disabled={enviandoProg || !programar.entiendo}
                      className="flex-1 py-2.5 bg-orange-500 hover:bg-orange-600 disabled:opacity-50 rounded-xl font-semibold transition active:scale-95 duration-75"
                    >
                      {enviandoProg ? 'Enviando...' : 'Programar igual'}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )
      })()}

      {/* Modal confirmación borrar */}
      {confirmarBorrar !== null && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-6">
          <div className="bg-neutral-900 rounded-2xl p-6 max-w-sm w-full border border-neutral-800">
            <h3 className="font-bold text-lg mb-2">¿Borrar programa?</h3>
            <p className="text-sm text-neutral-400 mb-6">
              {programas[confirmarBorrar]?.nombre ?? `Programa ${confirmarBorrar}`} — esta acción no se puede deshacer.
            </p>
            {!puedeEscribirPrograma(confirmarBorrar) && (
              <p className="text-sm text-amber-400 mb-3">{guardaSelectiva ? MSG_PROGRAMA_EN_MARCHA : MSG_BORRAR_EN_CURSO}</p>
            )}
            <div className="flex gap-2">
              <button
                onClick={() => setConfirmarBorrar(null)}
                className="flex-1 py-2 bg-neutral-800 hover:bg-neutral-700 rounded-lg transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => borrarPrograma(confirmarBorrar)}
                disabled={!puedeEscribirPrograma(confirmarBorrar)}
                className="flex-1 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg font-semibold transition active:scale-95 duration-75"
              >
                Borrar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal nuevo programa */}
      {nuevoPrograma !== null && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4 overflow-y-auto">
          <div className="bg-neutral-900 rounded-2xl p-5 max-w-sm w-full border border-neutral-800 my-4">
            <h3 className="font-bold text-lg mb-4">Nuevo programa</h3>

            <div className="mb-4">
              <label className="text-xs text-neutral-500 uppercase tracking-wider block mb-1">Nombre</label>
              <input
                type="text"
                value={nuevoPrograma.nombre}
                onChange={e => setNuevoPrograma({ ...nuevoPrograma, nombre: e.target.value })}
                placeholder="Ej: Bisque 980°C"
                maxLength={20}
                autoFocus
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:border-orange-500 focus:outline-none"
              />
            </div>

            <div className="mb-5">
              <div className="flex gap-1.5 text-xs text-neutral-500 uppercase tracking-wider mb-2 px-1">
                <span className="w-6 shrink-0"></span>
                <span className="flex-1">Vel °C/min</span>
                <span className="w-8 shrink-0 text-center text-[10px] tracking-normal">Cono</span>
                <span className="flex-1">Temp °C</span>
                <span className="flex-1">Tiempo min</span>
                <span className="w-5 shrink-0"></span>
              </div>

              <div className="space-y-2">
                {nuevoPrograma.pasos.map((paso, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <span className="text-orange-500 text-xs font-bold w-6 shrink-0">P{i + 1}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      placeholder="0"
                      value={nuevoPrograma.velTexto[i]}
                      onChange={e => editarVelocidadTextoNuevo(i, e.target.value)}
                      className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                    />
                    <span className="w-8 shrink-0 flex justify-center">
                      <input
                        type="checkbox"
                        checked={nuevoPrograma.conoModo[i] ?? false}
                        onChange={() => alternarConoNuevo(i)}
                        aria-label={`Paso ${i + 1}: elegir por cono`}
                        className="w-4 h-4 accent-orange-500"
                      />
                    </span>
                    {nuevoPrograma.conoModo[i] ? (
                      <SelectorCono
                        temperatura={paso.temperatura}
                        curva={curvaCono}
                        onElegir={temp => editarNuevoPaso(i, 'temperatura', String(temp))}
                      />
                    ) : (
                      <input
                        type="number"
                        min="0"
                        max="1260"
                        value={paso.temperatura || ''}
                        placeholder="0"
                        onChange={e => editarNuevoPaso(i, 'temperatura', e.target.value)}
                        className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                      />
                    )}
                    <input
                      type="number"
                      min="0"
                      value={paso.tiempo || ''}
                      placeholder="0"
                      onChange={e => editarNuevoPaso(i, 'tiempo', e.target.value)}
                      className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                    />
                    <button
                      onClick={() => quitarNuevoPaso(i)}
                      disabled={nuevoPrograma.pasos.length <= 1}
                      className="w-5 shrink-0 text-neutral-500 hover:text-red-400 disabled:opacity-30 transition text-sm"
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>

              {nuevoPrograma.pasos.length < 6 && (
                <button
                  onClick={agregarNuevoPaso}
                  className="mt-3 w-full py-1.5 border border-dashed border-neutral-700 hover:border-neutral-500 rounded-lg text-neutral-500 hover:text-neutral-300 text-sm transition"
                >
                  + Agregar paso
                </button>
              )}
              {nuevoPrograma.conoModo.some(Boolean) && (
                <NotaCono curva={curvaCono} onCambiar={cambiarCurvaCono} />
              )}
            </div>

            {!puedeCrear && <p className="text-sm text-amber-400 mb-3">{MSG_HORNEADA_EN_CURSO}</p>}

            <div className="flex gap-2">
              <button
                onClick={() => setNuevoPrograma(null)}
                disabled={guardandoNuevo}
                className="flex-1 py-2.5 border border-neutral-700 rounded-xl text-neutral-400 text-sm hover:bg-neutral-800 transition"
              >
                Cancelar
              </button>
              <button
                onClick={guardarNuevo}
                disabled={guardandoNuevo || !puedeCrear}
                className="flex-1 py-2.5 bg-orange-500 hover:bg-orange-600 disabled:opacity-50 rounded-xl font-semibold transition active:scale-95 duration-75"
              >
                {guardandoNuevo ? 'Guardando...' : 'Crear'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal edición de pasos */}
      {editPasos !== null && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4 overflow-y-auto">
          <div className="bg-neutral-900 rounded-2xl p-5 max-w-sm w-full border border-neutral-800 my-4">
            <h3 className="font-bold text-lg mb-4">Editar programa</h3>

            <div className="mb-4">
              <label className="text-xs text-neutral-500 uppercase tracking-wider block mb-1">Nombre</label>
              <input
                type="text"
                value={editPasos.nombre}
                onChange={e => setEditPasos({ ...editPasos, nombre: e.target.value })}
                maxLength={20}
                className="w-full px-3 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white text-sm focus:border-orange-500 focus:outline-none"
              />
            </div>

            <div className="space-y-3 mb-5">
              <div className="flex gap-1.5 text-xs text-neutral-500 uppercase tracking-wider mb-2 px-1">
                <span className="w-6 shrink-0"></span>
                <span className="flex-1">Vel °C/min</span>
                <span className="w-8 shrink-0 text-center text-[10px] tracking-normal">Cono</span>
                <span className="flex-1">Temp °C</span>
                <span className="flex-1">Tiempo min</span>
                <span className="w-5 shrink-0"></span>
              </div>

              {editPasos.pasos.map((paso, origIdx) => {
                if (!pasoActivo(paso)) return null
                const numVisible = editPasos.pasos.slice(0, origIdx).filter(pasoActivo).length + 1
                const totalActivos = editPasos.pasos.filter(pasoActivo).length
                return (
                  <div key={origIdx} className="flex items-center gap-1.5">
                    <span className="text-orange-500 text-xs font-bold w-6 shrink-0">P{numVisible}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={editPasos.velTexto[origIdx]}
                      onChange={e => editarVelocidadTexto(origIdx, e.target.value)}
                      onFocus={() => setUltimoPasoFocus(origIdx)}
                      className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                    />
                    <span className="w-8 shrink-0 flex justify-center">
                      <input
                        type="checkbox"
                        checked={editPasos.conoModo[origIdx] ?? false}
                        onChange={() => alternarCono(origIdx)}
                        aria-label={`Paso ${numVisible}: elegir por cono`}
                        className="w-4 h-4 accent-orange-500"
                      />
                    </span>
                    {editPasos.conoModo[origIdx] ? (
                      <SelectorCono
                        temperatura={paso.temperatura}
                        curva={curvaCono}
                        onElegir={temp => editarPaso(origIdx, 'temperatura', String(temp))}
                        onFocus={() => setUltimoPasoFocus(origIdx)}
                      />
                    ) : (
                      <input
                        type="number"
                        value={paso.temperatura || ''}
                        placeholder="0"
                        onChange={e => editarPaso(origIdx, 'temperatura', e.target.value)}
                        onFocus={() => setUltimoPasoFocus(origIdx)}
                        className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                      />
                    )}
                    <input
                      type="number"
                      value={paso.tiempo || ''}
                      placeholder="0"
                      onChange={e => editarPaso(origIdx, 'tiempo', e.target.value)}
                      onFocus={() => setUltimoPasoFocus(origIdx)}
                      className="flex-1 min-w-0 px-2 py-1.5 bg-neutral-800 border border-neutral-700 rounded text-white text-sm focus:border-orange-500 focus:outline-none"
                    />
                    <button
                      onClick={() => quitarPaso(origIdx)}
                      disabled={totalActivos <= 1}
                      className="w-5 shrink-0 text-neutral-500 hover:text-red-400 disabled:opacity-30 transition text-sm"
                    >
                      ✕
                    </button>
                  </div>
                )
              })}
              {editPasos.pasos.filter(pasoActivo).length < 6 && (
                <button
                  onClick={agregarPaso}
                  className="mt-3 w-full py-1.5 border border-dashed border-neutral-700 hover:border-neutral-500 rounded-lg text-neutral-500 hover:text-neutral-300 text-sm transition"
                >
                  + Agregar paso
                </button>
              )}
              {editPasos.conoModo.some((m, i) => m && pasoActivo(editPasos.pasos[i])) && (
                <NotaCono curva={curvaCono} onCambiar={cambiarCurvaCono} />
              )}
            </div>

            {!puedeEscribirPrograma(editPasos.idx) && (
              <p className="text-sm text-amber-400 mb-3">{guardaSelectiva ? MSG_PROGRAMA_EN_MARCHA : MSG_HORNEADA_EN_CURSO}</p>
            )}

            <div className="flex gap-2">
              <button
                onClick={() => setEditPasos(null)}
                disabled={guardandoPasos}
                className="flex-1 py-2.5 border border-neutral-700 rounded-xl text-neutral-400 text-sm hover:bg-neutral-800 transition"
              >
                Cancelar
              </button>
              <button
                onClick={guardarPasos}
                disabled={guardandoPasos || !puedeEscribirPrograma(editPasos.idx)}
                className="flex-1 py-2.5 bg-orange-500 hover:bg-orange-600 disabled:opacity-50 rounded-xl font-semibold transition active:scale-95 duration-75"
              >
                {guardandoPasos ? 'Guardando...' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
