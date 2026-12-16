// Espera entre reintentos contra el controlador: 5, 10, 20, 40 y de ahí en más 60 s.
const ESPERAS_REINTENTO_MS = [5_000, 10_000, 20_000, 40_000, 60_000]

// `fallos` = cantidad de intentos fallidos seguidos (1 = acaba de fallar el primero)
export function esperaReintento(fallos: number): number {
  return ESPERAS_REINTENTO_MS[Math.min(Math.max(fallos, 1), ESPERAS_REINTENTO_MS.length) - 1]
}
