// Compara versiones "x.y.z" por números, segmento a segmento ('3.6.9' < '3.6.10').
// Sin versión o con un formato que no se entiende: false (se trata como firmware viejo).
export function versionAlMenos(version: string | null | undefined, minima: string): boolean {
  if (!version || !/^\d+(\.\d+)*$/.test(version.trim())) return false
  const a = version.trim().split('.').map(Number)
  const b = minima.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const dif = (a[i] ?? 0) - (b[i] ?? 0)
    if (dif !== 0) return dif > 0
  }
  return true
}
