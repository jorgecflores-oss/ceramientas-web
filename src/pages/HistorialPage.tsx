import { useEffect, useMemo, useState, useCallback } from 'react'
import { useHornoStore } from '../store/hornoStore'
import { SelectorHorno } from '../components/SelectorHorno'
import { getHistorial, getHistorialCache, deleteHistorialItem, deleteHistorialAll } from '../services/historialService'
import type { Horneada } from '../types/horno'
import { feedbackBoton } from '../utils/feedback'
import { fechaHistorialValida, fechaEstimadaEntrada } from '../utils/entradaSinFecha'
import { firmaEntrada, leerFechasGuardadas, guardarFechaEntrada } from '../utils/fechasHistorial'
import { estimarFechaInicioDesdeEquipo } from '../utils/completarCurva'

const MOTIVO_INFO: Record<string, { texto: string; color: string }> = {
  normal:               { texto: '✓ Finalizado normalmente', color: 'text-green-500'  },
  alarma_exceso:        { texto: '⚠ Exceso de temp. final',  color: 'text-yellow-500' },
  alarma_critica:       { texto: '🚨 Temp. máxima superada', color: 'text-red-500'    },
  alarma_sensor:        { texto: '🚨 Falla de sensor (termocupla)', color: 'text-red-500' },
  detenido:             { texto: '⏹ Detenido (origen no registrado)', color: 'text-blue-400'   },
  detenido_remoto:      { texto: '⏹ Detenido desde la app',           color: 'text-blue-400'   },
  detenido_boton:       { texto: '⏹ Detenido en el controlador',      color: 'text-blue-400'   },
  rampa_rapida:         { texto: '⚠ Alarma rampa rápida',             color: 'text-yellow-500' },
  emergencia:           { texto: '⚡ Apagado de emergencia',  color: 'text-orange-500' },
  detenido_manualment:  { texto: '⏹ Detenido manualmente',   color: 'text-blue-400'   },
  detenido_manualmente: { texto: '⏹ Detenido manualmente',   color: 'text-blue-400'   },
  cancelado_usuario:    { texto: '⏹ Detenido manualmente',   color: 'text-blue-400'   },
}

function formatearFecha(timestamp: number): string {
  if (!timestamp) return 'Sin fecha'
  const fecha = new Date(timestamp * 1000)
  if (isNaN(fecha.getTime()) || fecha.getFullYear() < 2020) return 'Sin fecha'
  return fecha.toLocaleDateString('es-AR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

// "≈ 13/12/2026, 12:12 (estimada)": mismo formato (con año) que las entradas con fecha. formatearFecha recibe segundos.
function formatearEstimada(ms: number): string {
  return `≈ ${formatearFecha(ms / 1000)} (estimada)`
}

function formatearDuracion(h: number, m: number): string {
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}min`
}

function ModalConfirmar({ titulo, mensaje, onCancelar, onConfirmar }: {
  titulo: string; mensaje: string; onCancelar: () => void; onConfirmar: () => void
}) {
  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-6">
      <div className="bg-neutral-900 rounded-2xl p-6 max-w-sm w-full border border-neutral-800">
        <h3 className="font-bold text-lg mb-2">{titulo}</h3>
        <p className="text-sm text-neutral-400 mb-6">{mensaje}</p>
        <div className="flex gap-2">
          <button
            onClick={onCancelar}
            className="flex-1 py-2 bg-neutral-800 hover:bg-neutral-700 rounded-lg transition"
          >
            Cancelar
          </button>
          <button
            onClick={() => { feedbackBoton(); onConfirmar() }}
            className="flex-1 py-2 bg-red-600 hover:bg-red-700 rounded-lg font-semibold transition active:scale-95 duration-75"
          >
            Borrar
          </button>
        </div>
      </div>
    </div>
  )
}

export function HistorialPage() {
  const horno = useHornoStore(s => s.hornoActivo)

  const [historial, setHistorial] = useState<Horneada[]>([])
  const [cargando, setCargando] = useState(false)
  const [expandido, setExpandido] = useState<Set<string>>(new Set())
  const [confirmarBorrarTodo, setConfirmarBorrarTodo] = useState(false)
  const [confirmarBorrarItem, setConfirmarBorrarItem] = useState<Horneada | null>(null)

  const cargar = useCallback(async () => {
    if (!horno?.hornoId) return
    setCargando(true)
    try {
      const data = await getHistorial(horno.hornoId)
      setHistorial(data)
    } catch (e) {
      console.error('[historial]', e)
    } finally {
      setCargando(false)
    }
  }, [horno?.hornoId])

  useEffect(() => {
    const hornoId = horno?.hornoId ?? ''
    const cached = getHistorialCache(hornoId)
    if (cached.length > 0) setHistorial(cached)
    cargar()
  }, [cargar, horno?.hornoId])

  const hornoIdFecha = horno?.hornoId ?? ''
  // Fechas estimadas guardadas en este dispositivo (firma → ms). Solo se usan con fecha inválida.
  const [fechasGuardadas, setFechasGuardadas] = useState<Record<string, number>>({})
  useEffect(() => {
    setFechasGuardadas(hornoIdFecha ? leerFechasGuardadas(hornoIdFecha) : {})
  }, [hornoIdFecha])
  // Firmas repetidas en el historial actual: ambiguas, no se aplica ni se guarda fecha para ellas
  const conteoFirmas = useMemo(() => {
    const m: Record<string, number> = {}
    for (const h of historial) { const f = firmaEntrada(h); m[f] = (m[f] ?? 0) + 1 }
    return m
  }, [historial])

  // Fecha de la entrada 0 sin fecha ni guardada, calculada en segundo plano (t0 del equipo y, si no
  // responde, el snapshot): undefined = todavía no se sabe (se ve "Sin fecha"), null = no hay.
  const [fechaCalculada, setFechaCalculada] = useState<number | null | undefined>(undefined)
  const e0 = historial[0]
  const e0Ts = e0?.timestamp ?? 0
  const e0Programa = e0?.programa ?? ''
  const e0Horas = e0?.duracionHoras ?? 0
  const e0Min = e0?.duracionMinutos ?? 0
  const e0TempMax = e0?.tempMax ?? 0
  const e0Firma = e0 ? firmaEntrada(e0) : ''
  const e0Unica = !!e0 && conteoFirmas[e0Firma] === 1
  const e0Guardada = e0Unica && fechasGuardadas[e0Firma] !== undefined
  const hayE0ACalcular = !!e0 && !fechaHistorialValida(e0Ts) && !e0Guardada
  useEffect(() => {
    setFechaCalculada(undefined)
    if (!hornoIdFecha || !hayE0ACalcular) return
    let cancelado = false
    const entrada = { programa: e0Programa, tempMax: e0TempMax, duracionHoras: e0Horas, duracionMinutos: e0Min }
    estimarFechaInicioDesdeEquipo(hornoIdFecha, entrada, () => cancelado)
      .catch((): 'respaldo' => 'respaldo')
      .then(r => {
        if (cancelado) return
        // Equipo sin respuesta: respaldo con el snapshot guardado
        const ms = r === 'respaldo'
          ? fechaEstimadaEntrada(entrada, useHornoStore.getState().snapshots[hornoIdFecha] ?? null)
          : r
        setFechaCalculada(ms)
        // Una sola vez y solo si la firma es única (guardarFechaEntrada no pisa una existente)
        if (ms !== null && e0Unica && guardarFechaEntrada(hornoIdFecha, e0Firma, ms)) {
          setFechasGuardadas(leerFechasGuardadas(hornoIdFecha))
        }
      })
    return () => { cancelado = true }
  }, [hornoIdFecha, hayE0ACalcular, e0Ts, e0Programa, e0Horas, e0Min, e0TempMax, e0Firma, e0Unica])

  const alternarExpandido = (id: string) => {
    setExpandido(prev => {
      const nuevo = new Set(prev)
      if (!nuevo.delete(id)) nuevo.add(id)
      return nuevo
    })
  }

  const totalKwh   = historial.reduce((s, h) => s + (h.kWhConsumidos || 0), 0)
  const totalCosto = historial.reduce((s, h) => s + (h.costo         || 0), 0)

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
          {historial.length > 0 && (
            <button
              onClick={() => setConfirmarBorrarTodo(true)}
              className="px-3 py-2 border border-red-500/50 text-red-400 rounded-lg text-xs hover:bg-red-500/10 transition"
            >
              🗑 Borrar todo
            </button>
          )}
        </header>

        <SelectorHorno />

        {historial.length > 0 && (
          <div className="bg-neutral-900 rounded-xl p-4 mb-6 border border-neutral-800">
            <p className="text-xs text-neutral-400 uppercase tracking-wider mb-3">Resumen total</p>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div>
                <p className="text-2xl font-bold">{historial.length}</p>
                <p className="text-xs text-neutral-400 mt-1">horneadas</p>
              </div>
              <div>
                <p className="text-2xl font-bold">{totalKwh.toFixed(1)}</p>
                <p className="text-xs text-neutral-400 mt-1">kWh total</p>
              </div>
              <div>
                <p className="text-2xl font-bold text-orange-500">
                  ${Math.round(totalCosto).toLocaleString('es-AR')}
                </p>
                <p className="text-xs text-neutral-400 mt-1">costo total</p>
              </div>
            </div>
          </div>
        )}

        {cargando && historial.length === 0 && (
          <p className="text-center text-neutral-500 py-8">Cargando...</p>
        )}

        {!cargando && historial.length === 0 && (
          <div className="text-center py-12">
            <p className="text-6xl mb-4">🏺</p>
            <p className="text-neutral-300 font-semibold">Todavía no hay horneadas registradas</p>
            <p className="text-sm text-neutral-500 mt-2">Aparecerán aquí al finalizar cada proceso</p>
          </div>
        )}

        <div className="space-y-2">
          {historial.map((item, idx) => {
            const info = MOTIVO_INFO[item.motivo] ?? { texto: item.motivo || 'Desconocido', color: 'text-neutral-400' }
            const abierta = expandido.has(item.id)
            // Fecha inválida: la guardada en este dispositivo (firma única); si no hay, solo para la más
            // reciente la calculada en segundo plano. El resto queda en "Sin fecha". Solo se dibuja.
            const firma = firmaEntrada(item)
            const guardada = conteoFirmas[firma] === 1 ? fechasGuardadas[firma] : undefined
            const fechaEstimada = fechaHistorialValida(item.timestamp) ? null
              : guardada !== undefined ? guardada
              : idx === 0 && typeof fechaCalculada === 'number' ? fechaCalculada
              : null

            return (
              <div key={item.id} className="bg-neutral-900 rounded-xl border border-neutral-800 overflow-hidden">
                <div
                  onClick={() => alternarExpandido(item.id)}
                  className="w-full p-3 flex items-start justify-between text-left cursor-pointer"
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      alternarExpandido(item.id)
                    }
                  }}
                >
                  <div className="flex-1 min-w-0 pr-2">
                    <p className="font-semibold truncate">{item.programa || 'Programa desconocido'}</p>
                    <p className={`text-xs mt-1 ${info.color}`}>{info.texto}</p>
                    <p className="text-xs text-neutral-500 mt-1">
                      {fechaEstimada !== null ? formatearEstimada(fechaEstimada) : formatearFecha(item.timestamp)}
                    </p>
                  </div>
                  <div className="text-right shrink-0 mr-2">
                    <p className="text-orange-500 font-bold text-lg">{item.tempMax || '--'}°C</p>
                    <p className="text-xs text-neutral-500">temp máx</p>
                  </div>
                  <div className="flex flex-col items-center gap-1 shrink-0">
                    <button
                      onClick={(e) => { e.stopPropagation(); setConfirmarBorrarItem(item) }}
                      className="text-neutral-500 hover:text-red-400 transition p-1"
                    >
                      🗑
                    </button>
                    <span className="text-neutral-500 text-xs">{abierta ? '▲' : '▼'}</span>
                  </div>
                </div>

                {abierta && (
                  <div className="border-t border-neutral-800 p-3 grid grid-cols-3 gap-2 text-center">
                    <div>
                      <p className="text-xs text-neutral-400 uppercase tracking-wider">Duración</p>
                      <p className="text-sm font-semibold mt-1">
                        {formatearDuracion(item.duracionHoras, item.duracionMinutos)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-neutral-400 uppercase tracking-wider">Consumo</p>
                      <p className="text-sm font-semibold mt-1">{item.kWhConsumidos.toFixed(1)} kWh</p>
                    </div>
                    <div>
                      <p className="text-xs text-neutral-400 uppercase tracking-wider">Costo</p>
                      <p className="text-sm font-semibold text-orange-500 mt-1">
                        ${item.costo.toLocaleString('es-AR')}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>

      </div>

      {confirmarBorrarTodo && (
        <ModalConfirmar
          titulo="¿Borrar todo el historial?"
          mensaje="Esta acción no se puede deshacer."
          onCancelar={() => setConfirmarBorrarTodo(false)}
          onConfirmar={async () => {
            if (horno) {
              try {
                await deleteHistorialAll(horno.hornoId)
                setHistorial([])
              } catch {
                alert('Error borrando historial')
              }
            }
            setConfirmarBorrarTodo(false)
          }}
        />
      )}

      {confirmarBorrarItem && (
        <ModalConfirmar
          titulo="¿Borrar horneada?"
          mensaje={`${confirmarBorrarItem.programa || 'Programa desconocido'} — ${formatearFecha(confirmarBorrarItem.timestamp)}`}
          onCancelar={() => setConfirmarBorrarItem(null)}
          onConfirmar={() => {
            if (horno) {
              const id = confirmarBorrarItem.id
              deleteHistorialItem(horno.hornoId, id)
              setHistorial(prev => prev.filter(r => r.id !== id))
              setExpandido(prev => {
                if (!prev.has(id)) return prev
                const nuevo = new Set(prev)
                nuevo.delete(id)
                return nuevo
              })
            }
            setConfirmarBorrarItem(null)
          }}
        />
      )}
    </div>
  )
}
