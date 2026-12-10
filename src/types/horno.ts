export type EstadoHorno =
  | 'idle'
  | 'ejecutando'
  | 'rampa'
  | 'meseta'
  | 'pausado'
  | 'finalizado'
  | 'alarma_exceso'
  | 'alarma_critica'
  | 'alarma_sensor'
  | 'detenido_manualmente'
  | 'emergencia'
  | 'error'
  | 'sin datos'
  | 'conexion_directa'

export function esProcesoActivo(estado?: string | null): boolean {
  return estado === 'ejecutando' || estado === 'rampa' || estado === 'meseta' || estado === 'conexion_directa'
}

export function esProgramaActivo(estado?: string | null): boolean {
  return estado === 'ejecutando' || estado === 'rampa' || estado === 'meseta'
}

export type Page = 'horno' | 'programas' | 'historial' | 'config' | 'login'

export interface Horno {
  hornoId: string
  nombre: string
  ip?: string
  version?: string
  potencia?: number
}

export interface EstadoZona {
  id: number
  temp: number
  rele: boolean
  online: boolean
  fz?: number  // falla de zona: 0 normal, 1 termocupla abierta, 2 alarma sensor, 3 sobretemperatura
}

export interface EstadoMQTT {
  temperatura: number
  tempObj: number
  etapa: number
  etapaTotal: number
  horas: number
  minutos: number
  restanteMeseta: number | null
  rele: boolean
  rampaLenta: boolean
  rampaLentaSilenciada?: boolean  // undefined = firmware sin soporte (no manda rls)
  rampaRapida: boolean
  corteLuz: boolean
  termocuplaAbierta: boolean
  termocuplaConfirmada: boolean
  estado: EstadoHorno
  zonas?: EstadoZona[]
  programadoInicio?: number  // epoch seg del inicio programado, 0 sin agenda; undefined = firmware sin soporte
  programadoIdx?: number     // idx del programa agendado, -1 sin agenda
}

export interface Paso {
  velocidad: number
  temperatura: number
  tiempo: number
}

export interface PuntoCurva {
  t: number
  temp: number
  // Solo en la teórica de un arranque en caliente: marca el arranque real; lo anterior es reconstrucción
  ancla?: boolean
  // Punto auxiliar de la teórica ajustada: forma la línea, sin círculo ni tick
  intermedio?: boolean
  // Nodo del programa dibujado en otra temperatura (llegada anticipada): el tick usa este valor
  objetivo?: number
}

export interface Programa {
  nombre: string
  tipo: number
  tempFinal?: number
  pasos: Paso[]
}

export interface InfoHorno {
  hornoId: string
  nombre: string
  version: string
  mac: string
}

export interface LimitesConfig {
  potMin: number
  potMax: number
  factMin: number
  factMax: number
  consMin: number
  consMax: number
}

export interface ConfigHorno {
  nombre?: string
  potencia?: number
  factura?: number
  consumo?: number
  versionFirmware?: string
  limites?: LimitesConfig  // v3.6.0+ — ausente en firmware viejo
  sonidoAvisos?: boolean   // ausente = firmware sin soporte para silenciar avisos
}

export interface Horneada {
  id: string
  programa: string
  tempMax: number
  kWhConsumidos: number
  costo: number
  duracionHoras: number
  duracionMinutos: number
  timestamp: number
  motivo: string
}

export interface HorneadaFirmware {
  timestamp: number
  nombre: string
  temp_max: number
  kwh: number
  costo: number
  duracion_min: number
  estado?: number
  motivo?: string
}

export type TipoNotif =
  | 'corte_luz'
  | 'rampa_rapida'
  | 'rampa_lenta'
  | 'termocupla'
  | 'etapa'
  | 'meseta'
  | 'fin'
  | 'alarma_critica'
  | 'alarma_exceso'
  | 'alarma_sensor'
  | 'detenido'
  | 'programado_ok'
  | 'programado_fallo'

export interface NotifMQTT {
  tipo: TipoNotif
  msg?: string
  tempActual?: number
}