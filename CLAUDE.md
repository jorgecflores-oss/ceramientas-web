# CLAUDE.md — PWA ceramientas-web

Ruta: `C:\\Users\\Jorge\\ceramientas-web\\`

## Contexto

PWA control remoto hornos cerámica Ceramientas. Reemplaza gradualmente app Android.

Conecta ESP32 firmware v3.4.0+ vía MQTT WSS + HTTP LAN/AP.

## Stack

- Vite 8 + React 19 + TypeScript
- Tailwind CSS v4 (@tailwindcss/vite)
- Zustand (estado global)
- MQTT.js (WSS 8884 HiveMQ)
- Recharts (curva temperatura)
- Oxlint

## Reglas absolutas

- Clauco edita, actualiza historial en este CLAUDE.md, verifica build (`npm run build`) y commitea al terminar cada tarea.
- Jorge pushea a GitHub. Clauco no puede pushear (sin auth GitHub en el entorno).
- Un commit por tarea completa — no commitear cada edit individual.
- Español rioplatense código comentarios.
- Webapp: Clauco compila (`npm run build`) y commitea. No usar `NO COMPILAR` en sus prompts. Firmware: Jorge compila en Arduino IDE (más rápido, ahorra tokens).
- TypeScript estricto. Sin `any` salvo mapeo MQTT.
- Tailwind utility-first. No CSS files nuevos.
- Componentes funcionales + hooks. Sin clases.

## Estructura
src/
  services/
    mqttService.ts    ← singleton MQTT, mapeo estado
    hornoService.ts   ← HTTP endpoints firmware
  store/
    hornoStore.ts     ← Zustand: horno activo, estado, historial
  pages/
    LoginPage.tsx     ← IP + password
    HornoPage.tsx     ← temperatura, control, PARAR
  types/
    horno.ts          ← EstadoMQTT, Programa, InfoHorno
  utils/
    constants.ts      ← broker MQTT, storage keys
    exportarInforme.ts ← exportarInformeHorneada / exportarCurvaHorno (.txt para IA)
    espaciarPuntos.ts  ← espaciarMismoMinuto (reparte puntos con igual minuto, solo al dibujar)
    guardaHorneada.ts  ← useGuardaHorneada: estado vivo fuera de HornoPage; bloquea ejecutar/programar/restaurar con horneada en curso, y guardar/borrar según firmware y programa en marcha
    version.ts         ← versionAlMenos (compara versiones por números)
    programado.ts      ← inicio programado: proximaOcurrencia, inicioValido, formatearDiaHora, mensajeErrorProgramado; pasosEfectivos/duracionMinutos/duracionTotal
    preparaExport.ts   ← prepararExportacion: completa curva desde el equipo, eventos, AVISOs (previo al export)
    completarCurva.ts  ← completarCurvaEquipo / completarCurvaAlAbrir / bajarCurvaHastaTotal: completa la curva guardada desde la RAM del equipo (verifica misma horneada, fusiona páginas parciales)
    entradaSinFecha.ts ← validaciones compartidas de entradas de historial "Sin fecha" (resolverProgramaDesdeHistorial y fecha estimada de HistorialPage)
    fechasHistorial.ts ← firmaEntrada / leerFechasGuardadas / guardarFechaEntrada: fechas estimadas del Historial guardadas en el dispositivo (STORAGE_KEYS.HISTORIAL_FECHAS)
  App.tsx             ← router login/horno
  main.tsx
  index.css           ← @import "tailwindcss"

## Firmware endpoints v3.4.0

Ver documentación en workspace principal.
Base: público `/info`, `/wifi/scan`, `/estado` (GET sin auth), `/wifi` (GET/POST).
Con auth `X-Auth`: `/comando`, `/historial`, `/curva`, `/programas`, `/programas/{idx}`, `/config`, `/ota`, `/ota/status`.
Inicio programado (admin): `POST /programado` `{idx, inicio (epoch seg), acepta}` → `{ok, inicio, idx}`; `DELETE /programado` → `{ok}`. Errores en `error`: zona_esclava, faltan_datos, horno_ocupado, corte_pendiente, sin_hora, inicio_fuera_de_rango, programa_inexistente, requiere_aceptacion. Estado: `pi`/`pp` (MQTT), `programadoInicio`/`programadoIdx` (HTTP).
Password = últimos 6 hex MAC.

## MQTT

- Broker: `wss://e4aa6c1aae5f48b0a09026ebdcde979c.s1.eu.hivemq.cloud:8884/mqtt`
- User: `ceramientas`
- Topics:
  - `ceramientas/{hornoId}/estado` (sub) — payload corto `t,to,e,ea,et,h,m,r,rl,rr,cl`
  - `ceramientas/{hornoId}/comando` (pub) — string comando
  - `ceramientas/{hornoId}/notif` (sub) — notificaciones tipadas

## Estado v3.4.0 firmware ejemplo

```json
{"t":16,"to":0,"e":"idle","ea":1,"et":1,"h":0,"m":16,"r":false,"rl":false,"rr":false,"cl":false}
```

## Fases desarrollo

Fase 1: paridad mínima ✅ COMPLETA
- [x] Login IP + password
- [x] HornoPage con temperatura real time
- [x] Botón PARAR
- [x] Cache IP localStorage
- [x] Curva SVG (Recharts) — real + teórica superpuesta
- [x] Lista programas + ejecutar
- [x] Historial últimos 30 + borrar individual/todo
- [x] Config básica (potencia, factura, consumo, nombre)

Fase 2: interacción completa (en curso)
- [x] OTA desde webapp (ConfigPage — polling real /ota/status)
- [x] Configurar WiFi (abre PAGINA_SETUP firmware en nueva pestaña)
- [x] Editar tempFinal de programas (inline, todos los slots)
- [x] Editar pasos de programas custom (idx ≥ 4, modal)
- [x] Borrar programas custom (idx ≥ 4, con confirmación)
- [x] Crear programas nuevos (modal nombre + pasos, slot libre idx 4-43, 40 slots)
- [x] Restaurar predefinidos (ConfigPage, fallback MQTT→HTTP, comando firmware)
- [x] Agregar/quitar pasos en modal editar (inserta en posición de foco)
- [x] Recuperación corte luz (UI) — banner + modal continuar/detener, cooldown 30s
- [x] Multi-horno — SelectorHorno + store completo; login page acepta onVolver; ConfigPage con botón "Agregar horno"

Fase 3: push
- [x] Web Push VAPID — webapp + Service Worker
- [x] Cloudflare Worker intermediario — Durable Object MQTT→push
- [ ] Deploy Worker + completar PUSH_WORKER_URL en constants.ts

## Comandos dev

```powershell
npm run dev        # localhost:5173
npm run build      # dist/ — Clauco corre esto antes de cada commit
npm run preview
```

Deploy futuro: GitHub Pages via gh-pages.

## Modos conexión

PWA debe funcionar 3 escenarios:
1. AP ESP32 hotspot (192.168.4.1) — solo HTTP
2. Misma LAN (IP DHCP) — HTTP + MQTT
3. Internet remoto — solo MQTT

`probeAP()` detecta escenario 1 timeout 800ms.
`cacheIP()` persiste última IP LAN conocida.

## Vinculación

Procedimiento único (por código de 4 dígitos):

1. Conectar el horno a un WiFi con internet desde su red `CERAMIENTAS_XXXX` (página de setup en `http://192.168.4.1`).
2. Con internet en el teléfono, en "Agregar horno" escribir los 4 últimos caracteres del nombre de red (`XXXX`) y tocar **Vincular**.

La app busca el horno por MQTT (`descubrirHornosMQTT` sobre `ceramientas/+/estado`) filtrando por sufijo del `hornoId`, corta apenas encuentra coincidencia y prueba la password derivada y la invertida.

No hay detección por AP: iOS/WebKit bloquea pedidos a `http://192.168.4.1` desde una página `https` (mixed content / acceso a red local), así que la PWA no puede hablar con el horno en modo hotspot.

## Historial commits

- Init: Vite + React + TS + Tailwind + MQTT + Zustand + Recharts
- Feat: LoginPage + HornoPage + servicios + store
- Feat: ProgramasPage, HistorialPage, ConfigPage, BottomNav, CurvaGrafico
- Feat: curva teórica superpuesta, SelectorHorno, multi-horno store
- Feat: PWA installable con Service Worker (vite-plugin-pwa)
- Feat: iconos PWA
- Feat: LED tercer estado Local + descubrimiento MQTT + guard payload vacío
- Feat (2026-07-09): OTA desde webapp — postOTA, getOTAStatus, modal polling real
- Feat (2026-07-09): Configurar WiFi — detecta AP, abre PAGINA_SETUP en nueva pestaña
- Feat (2026-07-09): Editar tempFinal inline + editar pasos (modal) + borrar programas custom
- Feat (2026-07-09): Multi-horno — LoginPage acepta onVolver, ConfigPage con "Agregar horno", Page type incluye 'login'
- Fix (2026-07-09): CurvaGrafico — muestra curva teórica desde el arranque aunque historialTemp esté vacío
- Fix (2026-07-14): inputs vacios en modal edición (valor || '' con placeholder)
- Fix (2026-07-14): validación temp custom 30–1300°C en guardarPasos
- Fix (2026-07-14): re-POST pasos antes de ejecutar + STORAGE_KEYS.ULTIMO_PROG
- Fix (2026-07-14): MQTT silencioso — propagar errores firmware tras mqttRequest
- Fix (2026-07-14): curva programas custom — idx exacto sin mezclar predefinidos + refetch ProgramasPage
- Feat (2026-07-15): descubrimiento IP local — firmware publica IP en GET /info, webapp lo cachea al abrir HornoPage
- Fix (2026-07-15): negativo-cache del probe AP (elimina 500ms de overhead por request en LAN)
- Fix (2026-07-15): refreshIPCache() en HornoPage — cachea IP sin necesidad de re-vincular tras actualizar firmware
- Feat (2026-07-15): Web Push — push-worker/ (Cloudflare Worker + Durable Object MQTT→push), src/sw.ts, pushService.ts, botón campana HornoPage
- Feat (2026-07-15): Notificaciones ntfy.sh — firmware HTTP POST a ntfy.sh en paralelo a MQTT; botón campana abre ntfy.sh/ceramientas-{hornoId} para suscribirse sin servidor
- Fix (2026-07-15): UX notificaciones — elimina botón campana; modal ntfy se muestra automáticamente la primera vez por hornoId (flag localStorage); instrucciones paso a paso para descargar y configurar la app ntfy
- Fix (2026-07-16): postOTA con fallback MQTT — reemplaza implementación HTTP-only que fallaba con "No se pudo encontrar el horno" en hornos vinculados solo por MQTT
- Fix (2026-07-24): normalización signos rampa al guardar — `normalizarSignosRampa()` en ProgramasPage corrige velocidad negativa automáticamente en `guardarNuevo` y `guardarPasos` cuando temperatura del paso es menor a la del anterior
- Fix (2026-08-04): advertencia real en modal de desvincular horno — explica que el horno quedó reclamado y que necesita "Compartir ID" de otro dispositivo o reset físico (↑↓ 10 seg)
- Feat (2026-08-04): filtrar hornos reclamados en detección — `consultarInfoMQTT()` consulta `/info` vía MQTT; `buscarHornos` en LoginPage solo muestra hornos con `reclamado: false`; si se detectan hornos pero todos reclamados, muestra error específico
- Feat (2026-08-05): v3.4.13 — curva incremental `getCurva(id, desde)`, `aplicarCurvaFirmware` reemplaza `mergeCurvaFirmware`; epoch detecta nueva sesión; `curvaEpochMap`/`curvaDesdeMap`/`CURVA_META` en store; throttle 5s en fetch MQTT; fetch final al terminar proceso
- Feat (2026-08-05): v3.4.13 — soporte Conexión Directa: estado `conexion_directa` en `EstadoHorno`; helpers `esProcesoActivo`/`esProgramaActivo`; `iniciarSesionDirecta()` en HornoPage; `guardarSnapshot` sin exigir curva teórica; `Snapshot` suma `modo`/`programa`
- Feat (2026-08-05): v3.4.13 — exportación informe: `exportarInforme.ts` genera .txt listo para IA con prompt, tabla programa y datos; botón "Exportar informe" / "Exportar curva del horno" en HornoPage cuando hay snapshot
- Fix (2026-08-05): v3.4.13 — ancla curva teórica usa primer punto real del firmware al reconectar mid-process (elimina fallback 20°C hardcodeado)
- Fix (2026-08-06): v3.4.13 — ConfigPage fetch `version.json` con `cache: 'no-store'` para evitar falso "sin update"
- Fix (2026-08-06): v3.4.13 — `CURVA_META` persiste `t0` para restaurar alineación de Conexión Directa al recargar
- Fix (2026-08-06): v3.4.13 — resync curva real sin depender de ancla teórica; si ancla teórica ya existe la reutiliza y sale temprano tras `reemplazarCurvaCompleta`; sin ancla, usa horas/minutos del estado
- Fix (2026-08-06): v3.4.13 — `resincronizarCurvaReal()` extraída como función reutilizable (loop paginado + `reemplazarCurvaCompleta`); reconexión Conexión Directa también ejecuta resync
- Feat (2026-08-08): capacidad 44 programas — ProgramasPage elimina distinción predefinido/personal; editar+borrar en todos los slots; 40 slots custom (idx 4-43); validación temp 30-1260°C; ConfigPage: botón "Restaurar predefinidos" dispara comando `restaurar_predef` al firmware
- Feat (2026-08-08): agregar/quitar pasos en modal editar — `agregarPaso()`/`quitarPaso()` en modal editar; inserción en posición de foco; tope 6 pasos consistente con firmware; `restaurarPredefinidos()` en ConfigPage con fallback MQTT→HTTP
- Fix (2026-08-08): `fetchProgramasOnce` descarta caché con largo ≠ 44 para evitar datos obsoletos post-migración
- Fix (2026-08-08): Service Worker — `skipWaiting` + `clientsClaim` para completar ciclo de auto-update sin intervención del usuario
- Fix (2026-08-08): validar estructura de `programasCache` y snapshots al hidratar desde localStorage; descarta silenciosamente datos obsoletos cuya forma no coincida con capacidad actual
- Fix (2026-08-08): `guardarSnapshot` deriva `tInicio` del primer punto real del historial cuando `tIniciosMap` está vacío (sesión Conexión Directa sin curva teórica), en lugar de abortar
- Feat (2026-08-08): `setCurvaTeorica` siembra punto de origen en `historialTemps` al arrancar (solo si estaba vacío); `guardarSnapshot` guarda aunque no haya puntos reales; CurvaGrafico: Conexión Directa muestra curva real sola sin overlay teórico
- Fix (2026-08-08): CurvaGrafico — `containerRef` queda enganchado al div principal aunque el primer render no tenga datos (elimina early return que impedía el ref); soporte `gesturestart/gesturechange/gestureend` para pinch-to-zoom en Safari/Mac trackpad con guard `touchPinchActivo`
- Fix (2026-08-08): CurvaGrafico — clamp de `tAhora`: si el ancla teórica adelanta la línea "ahora" respecto a los datos reales acumulados, se fuerza al máximo entre ambos timestamps
- Fix (2026-08-09): `guardarSnapshot` en todos los estados terminales — agrega `alarma_exceso`, `alarma_critica`, `emergencia`, `error` y `detenido_manualmente` a `actualInactivo` para que el fetch final de curva corra en cualquier transición desde proceso activo
- Fix (2026-08-12): curva teórica arranca desde primer punto real también en horneada nueva (no solo en reconexión)
- Fix (2026-08-13): HornoPage elimina rama que llamaba `clearCurvaTeorica()` cuando `prev===null` y horno ya inactivo — evitaba que el snapshot cargado de localStorage quedara pisado al reconectar
- Fix (2026-08-13): ProgramasPage — `agregarPaso()` inserta después del paso con foco activo (`ultimoPasoFocus` con `onFocus` en los 3 inputs de cada fila); reset al abrir modal
- Feat (2026-08-13): `vincularDetectadoAP` reclama password al conectar por AP — `postConfigAP()` en hornoService envía POST /config con X-Auth derivada; si el firmware devuelve `nuevaPass` la persiste antes de `agregarHorno`
- Feat (2026-08-13): acceso permanente al topic ntfy — ConfigPage muestra topic con botón Copiar; LoginPage: cada horno guardado expande ID completo + topic ntfy, ambos copiables
- Fix (2026-08-14): texto "Temperatura actual:" en modal rampa rápida pasa a `text-white` (igual fix que modal corte de luz del 2026-08-13)
- Feat (2026-08-14): recuperar snapshot al abrir con horno inactivo — HornoPage intenta cargar snapshot desde caché local; si no existe, hace fetch de la curva completa al firmware
- Feat (2026-08-30): continuar post-corte de luz preserva curva histórica — historialTemps no se borra al rearrancar con `keepHistorial=true`; store agrega `continuarEpoch` para que `aplicarCurvaFirmware` use datos pre-corte como base al llegar el nuevo epoch del firmware; retry del comando "continuar" cada 8s × 3 (compensa ventanas de desconexión MQTT durante POSTs ntfy.sh)
- Fix (2026-08-30): serializar requests MQTT por hornoId — `chainMqttRequest` con Promise-chain garantiza un único request en vuelo por horno; resuelve timeout GET /programas causado por el slot único `mt_reqPendiente` del firmware que solo procesa el último mensaje recibido cuando llegan varios en el mismo `mqttClient.loop()`
- Feat (2026-08-30): curvaMeta retain — firmware publica `ceramientas/{id}/curvaMeta` (retained) con pasos RAM reales al iniciar proceso; webapp suscribe y usa esos pasos directamente en lugar de hacer GET /programas; permite curva correcta aunque tempFinal fue modificado desde el controlador físico antes de arrancar; se borra al terminar/detener/alarma
- Feat (2026-08-30): botón "Reiniciar app" en ConfigPage — guarda hornoId+password de todos los hornos en sessionStorage, limpia localStorage, desregistra Service Workers, recarga; main.tsx restaura las credenciales antes de montar la app
- Fix (2026-09-06): temperatura congelada en Chrome mobile — Chrome en Android puede suspender el WebSocket sin cerrarlo; el cliente MQTT reporta conectado pero los mensajes dejan de llegar. Timer de tick (2s) ahora detecta silencio MQTT >60s y dispara `fetchEstadoFresco` HTTP como fallback; si además `estaConectado()` es false, reconecta MQTT.
- Fix (2026-09-09): WebSocket congelado al cargar programas (Galaxy A12 Android 13) — `_lastMessageTs` trackea timestamp del último mensaje recibido en mqttService; `_mqttRequestDirect` detecta silencio >60s con WS aparentemente vivo y fuerza reconexión antes de publicar (limiteEspera 10s tras reconexión). ProgramasPage: error más claro + botón Reintentar.
- Fix (2026-09-09): GET /programas falla por buffer MQTT insuficiente en ESP32 — `fetchProgramasOnce` llama `refreshIPCache` (/info vía MQTT, respuesta pequeña) antes del fetch para descubrir IP y preferir HTTP (sin límite de buffer); segundo intento HTTP directo bypaseando cooldown `_httpFailedTs`; timeout MQTT de `getProgramas` reducido a 8s; `hornoRequest` acepta `mqttTimeoutMs` opcional.
- Fix (2026-09-09): confirm antes de ejecutar programa custom si re-POST falla sin red local — protege el caso donde EEPROM fue reseteada desde la última save HTTP exitosa.
- Fix (2026-09-12): anclar T0 curva real con epoch del firmware (hist_timestamp_inicio, Unix real) — `aplicarCurvaFirmware` y `resincronizarCurvaReal` usan `resp.epoch * 1000` cuando `epoch > 1700000000`; elimina corrimiento del cero entre dispositivos que se conectan en distintos momentos; fallback a heurística previa cuando NTP no está sincronizado.
- Fix (2026-09-12): `aplicarDesdeMetaSiDisponible` completa `tempFinal` en el Programa armado desde curvaMeta — usa `ultimoPaso.t` del payload retenido del firmware; necesario para que `guardarSnapshot` tenga tempFinal correcto al terminar el proceso.
- Fix (2026-09-12): ancla curva teórica al reconectar usa epoch real del firmware — `calcularYGuardarCurva` rama !esNuevo y rama esNuevo&&!keepHistorial leen `tIniciosMap[hornoId]` tras `resincronizarCurvaReal` (que ya corrigió el valor con el epoch); elimina corrimiento entre curva real y teórica en reconexión mid-process.
- Feat (2026-09-15): tramo reconstruido (naranja punteado) en CurvaGrafico — segmento teórico previo al primer punto real disponible; visible tras microcortes o cuando la app estaba cerrada al arrancar la horneada; `reconstruidoPath` useMemo filtra `teoricoEf` por `t <= primerRealT` con punto de cierre interpolado; se dibuja antes que el real sólido en el SVG.
- Fix (2026-09-15): `calcularYGuardarCurva` — rama `esNuevo=false` sin ancla cacheada usa `curvaMeta.tempInicio` (temperatura al arranque real, NVS firmware) para `tempAncla` en lugar del primer punto del buffer actual; fallback a heurística `tCapture - procesoMs` si resync falla pero curvaMeta tiene `tempInicio`; tipo `CurvaMetaPayload` agrega `tempInicio?: number`.
- Docs (2026-09-29): firmware (base V3_6_0) arregla `extractStr` con desescape JSON — edición de programas custom vía MQTT deja de fallar; CLAUDE.md actualiza sección "Edición custom por MQTT".
- Fix (2026-09-29): errores reales y vinculación robusta — ProgramasPage `mensajeErrorGuardado()` distingue firmware ≤3.6.0 ("nombre requerido" con nombre válido) de falta de conexión MQTT (sin texto hotspot/IP local); ConfigPage `guardarNombre` relee GET /config y falla con "El horno no aplicó el cambio" si no coincide (se saltea si firmware no devuelve `nombre`); `verificarHornoMQTT` reintenta con derivada invertida ante 401 sin pass explícita y devuelve `razon?: 'ok'|'timeout'|'auth'`; LoginPage muestra mensaje distinto según razón.
- Fix (2026-09-29): ConfigPage `guardarParams` verifica `setconfig` — relee GET /config hasta 3 veces (1s entre lecturas) y compara potencia/factura/consumo; si no coincide muestra "El horno no aplicó el cambio" y refleja en los inputs los valores reales del horno; campos ausentes (firmware viejo) no se verifican; si ninguna lectura responde avisa "Comando enviado, pero no se pudo verificar".
- Fix (2026-09-29): LED conexión — `registrarRespuesta` ignora respuestas `http` si la última fue `mqtt` hace <60s (`VENTANA_MQTT_PROTEGIDA`); evita que GET /config, /programas, /estado por HTTP pasen el LED de verde (Online) a azul (Local) con MQTT sano. El fallback de HornoPage (>60s sin respuesta) sigue viendo el timestamp MQTT.
- Fix (2026-09-30): ConfigPage nombre del horno — `limpiarNombre()` quita `"` y `\` al tipear/guardar y recorta a 19 bytes UTF-8 (`TextEncoder`), con aviso corto bajo el input; mqttService: JSON inválido en `/res` recupera `reqId` por regex y rechaza el pedido pendiente con "Respuesta inválida del horno" en vez de esperar al timeout; ProgramasPage: texto de firmware viejo pasa a "anterior a la última versión".
- Feat (2026-10-01): HistorialPage etiqueta motivos nuevos del firmware (`detenido_remoto`, `detenido_boton`, `rampa_rapida`; `detenido` pasa a "origen no registrado"); HornoPage: notif `corte_luz` abre modal solo si el estado tiene `corteLuz` (firmware espera decisión), si no muestra toast "reanudación automática"; botón Cancelar del modal corte de luz pide `confirm()`.
- Fix (2026-10-01): toast de corte de luz con reanudación automática usa `notif.msg` del firmware (incluye motivo de reset y temperatura), fallback al texto genérico.
- Feat (2026-10-01): ConfigPage — botón "Ver últimos reinicios del controlador" bajo el pie de versión; consulta `GET /info` bajo demanda vía `hornoRequest` y muestra `resets` (log NVS firmware, últimos 5, `*` = horneada activa); fallback a `reset` (solo el último) en firmware viejo.
- Fix (2026-10-01): toast de corte de luz convierte "850C" → "850°C" (misma regex que rama `meseta`).
- Fix (2026-10-01): toast de corte de luz convierte TODAS las temperaturas (regex global `/([+-]?\d+)C\b/g`), incluye el `dT` con signo que agrega el firmware ("dT -12C" → "dT -12°C").
- Feat (2026-10-01): silenciar alarma rampa lenta — `EstadoMQTT.rampaLentaSilenciada?` (mapeado de `rls` MQTT / `rampaLentaSilenciada` HTTP, sin default); HornoPage: con `rampaLenta` y `rls===false` banner amarillo + botón "🔕 Silenciar" (comando `silenciar_rampa_lenta`); con `rls===true` texto chico "silenciada hasta el próximo cambio de etapa"; firmware viejo (campo ausente) no muestra nada.
- Feat (2026-10-01): informe de horneada — rampa real vs programada por etapa. `calcularResumenEtapas` mide cada rampa desde su arranque REAL (cruce de la etapa anterior + su meseta), no desde el teórico acumulado → el atraso de una etapa ya no contamina las siguientes. Por paso: tramo, rampa real (C/min), % de lo programado, estado (`cumple`/`atrasada`/`atrasada (riesgo alarma)` si atraso > 10 min/`adelantada`/`no alcanzada`/`sin rampa`/`sin datos`) y velocidad sugerida (90% de la real, solo si atrasada, con el signo de la programada). Tras la tabla: nota de alarma (15 min) y DURACION TOTAL programada vs con velocidades sugeridas. Prompt reescrito: tabla PROGRAMA SUGERIDO, análisis en prosa tramo por tramo usando RANGOS, caso "no alcanzada", sin columnas delta/margen.
- Fix (2026-10-01): `calcularRangosRampa` subestimaba la rampa ~4x — la curva del firmware sella `m` en minutos enteros (`(ahora - tiempoInicioCurva) / 60000UL`, división entera; struct `PuntoCurva {uint16_t m; int16_t t}`), y el store arma `t = t0 + m*60000` (`reemplazarCurvaCompleta`, `aplicarCurvaFirmware`), así que llegan varias muestras con el mismo `t`. Los pares consecutivos con dt=0 se descartaban y los que cruzaban de minuto se dividían por 1 min. Ahora: promedio por banda = (última − primera) / (tÚltimo − tPrimero) (≥2 puntos y ≥1 min, si no la banda no sale); mín/máx = ventanas de 5 min asignadas a la banda del punto de arranque; banda sin ventanas → mín = máx = promedio. Prompt de "Exportar curva del horno" pide sugerir ≤ 90% del promedio.
- Feat (2026-10-02): informe por etapa tras resetear la app — `resolverProgramaDesdeHistorial()` en exportarInforme.ts: con snapshot `directa` busca en GET /historial la entrada con timestamp en [tInicio − 30 min, último punto + 30 min] (la más cercana a tInicio), toma de GET /programas el programa con el mismo nombre (trim, sin mayúsculas) y arma la curva teórica desde el primer punto real; cualquier fallo → null. El informe agrega AVISO bajo `PROGRAMA:` (programa tomado por nombre, puede haber sido editado) y el prompt pide mencionarlo. HornoPage: botón "Exportar informe / curva" en modo directa, muestra "Preparando..." mientras resuelve; sin coincidencia exporta curva libre. Modo `programa` sin cambios.
- Feat (2026-10-02): `resolverProgramaDesdeHistorial` con historial "Sin fecha" (timestamp 0 o < 2020) — si NINGUNA entrada tiene fecha válida, usa la más reciente (índice 0) validando plausibilidad: `tempMax` ≥ máx real − 10 y algún paso del programa ≥ máx real − 20; marca `programaOrigenSinFecha` y el informe usa un AVISO específico. Con alguna entrada fechada fuera de ventana sigue devolviendo null.
- Fix (2026-10-02): rama sin fecha de `resolverProgramaDesdeHistorial` ya no exige que TODO el historial esté sin fecha — basta con que la entrada más reciente (índice 0) tenga fecha inválida; entradas viejas fechadas no la bloquean. Si el índice 0 tiene fecha válida fuera de ventana → null (curva libre).
- Fix (2026-10-02): informe con programa recuperado del historial cuando la curva del equipo arranca a mitad del programa — `alinearInicioPrograma()` detecta el primer paso con rampa no alcanzado por T0; si no es el primero: con |objetivo − T0| ≥ 15 ancla en (T0, primer punto), si < 15 ancla en el cruce del objetivo y arranca en el paso siguiente. Teórica = `calcularCurvaTeorica(pasos.slice(pasoInicial), anclaTemp, anclaT)`; `SnapshotInforme` suma `pasoInicial`/`anclaT`/`anclaTemp` (tInicio intacto). `calcularResumenEtapas` acepta `pasoInicial`: pasos previos salen "previa a la ventana". AVISO de ventana + "DURACION RESTANTE DESDE EL PASO P+1". Etapa "no alcanzada" con ≥ 10 min de datos y < 95% ahora sugiere velocidad (90% de la real).
- Fix (2026-10-02): microcorte no borra la curva previa — `reemplazarCurvaCompleta` con mismo epoch y historial previo hace merge (conserva puntos con t < primer punto del buffer, downsample si > 500, mantiene `tIniciosMap` si hubo conservados); `aplicarCurvaFirmware` con mismo epoch y `resp.total < curvaDesdeMap` (buffer del firmware reiniciado) pone desde=0 sin tocar historial, y al releer desde 0 descarta del historial previo lo que se solapa con el primer punto nuevo.
- Fix (2026-10-02): informe — el fallback a curva libre ya no es silencioso. `ultimoMotivoRecuperacion` (export de exportarInforme.ts) guarda en ASCII por qué falló `resolverProgramaDesdeHistorial` (error/historial vacío/sin candidata/sin fecha no es la más reciente/nombre sin match/validación de temperatura/sin pasos útiles/error inesperado) + `console.warn('[INFORME_RECUPERAR]')`; `exportarCurvaHorno` agrega AVISO con el motivo si no está vacío.
- Fix (2026-10-03): marcador y curva siguen el reloj del equipo tras reanudar — firmware nuevo manda `t0` en /curva (origen Unix del reloj del proceso; `epoch` sigue siendo la fecha original). `anclaCurva(resp)` en hornoStore.ts prefiere `t0` sobre `epoch` (ambos > 1700000000, si no null → fallback previo); la usan `aplicarCurvaFirmware` y `resincronizarCurvaReal`. `curvaEpochMap` sigue con `resp.epoch`. Nueva acción `rebasarCurva(hornoId, resp)`: solo con `t0` válido y mismo epoch (o "continuar" pendiente), si el ancla guardada (`tIniciosMap`, o `CURVA_META.t0` si estaba nulleado) difiere > 5 min → `tIniciosMap`/`CURVA_META.t0` = ancla nueva, descarta puntos con t < ancla − 60 s, recalcula la teórica con el mismo programa y `tempInicio` (actualiza `INICIO` y `tInicio` → xAhora ≈ TIEMPO del equipo). Diferencia ≤ 5 min: comportamiento previo (merge de microcorte intacto); oscilación ≤ 2 s del `t0` conserva el ancla guardada. `calcularYGuardarCurva`: `mismaHorneada` no reutiliza el ancla cacheada si el resync re-basó. Firmware sin `t0`: sin cambios.
- Feat (2026-10-03): ConfigPage — reinicios del controlador traducidos. `MOTIVOS_RESET` + `traducirReset()` (power-on, watchdog-tarea, watchdog-interrupcion, watchdog, brownout-caida-tension, software, panic, reset-externo, desconocido; `*` → "con horneada activa"; motivo fuera de tabla se muestra tal cual). El botón "Ver últimos reinicios del controlador" (misma consulta GET /info bajo demanda) ahora muestra "Último reinicio: …" e "Historial: …"; firmware sin `reset`/`resets` no muestra esas líneas.
- Fix (2026-10-03): ancla de curva con firmware sin `t0` (3.6.2) + traslado de puntos al re-basar. `resincronizarCurvaReal`: sin `t0` válido, con `epoch` válido y proceso activo, si `|epoch*1000 − tAncla| > UMBRAL_REBASE_MS` usa `round(tAncla/1000)` como `t0` sintético (`tAncla` = ahora − horas/minutos del equipo); `curvaEpochMap` sigue con el epoch real. `aplicarCurvaFirmware`: poll sin `t0` y mismo epoch conserva el ancla guardada (`anclaGuardada()`: `tIniciosMap` o `CURVA_META.t0`) si difiere de `epoch*1000` más que el umbral — no deshace el re-base. `rebasarCurva(hornoId, resp, primerM)`: ya no descarta; traslada los puntos con `t < tCorte − 60 s` (`tCorte` = ancla nueva + `primerM` min) sumando `delta` = ancla nueva − vieja, descarta solo los trasladados que caen en `t' ≥ tCorte` (solapan con el buffer nuevo); sin puntos en la respuesta no re-basa (espera al primer poll con puntos). Pendiente: "continuar" con la app abierta en firmware sin `t0` no pasa por el resync → no arma `t0` sintético hasta reabrir la app.
- Fix (2026-10-03): HornoPage no borra el historial por antigüedad al abrir la app si hay epoch Unix guardado (`curvaEpochMap` o `CURVA_META.epoch` > `UNIX_MINIMO`) — tras un corte `procesoMs` es menor que el tiempo real y el historial previo quedaba fuera del límite; ahora decide el resync (mismo epoch conserva y traslada, epoch distinto reemplaza). Sin epoch guardado: borra como antes. Pendiente: con epoch distinto y resync fallido, el primer poll usa el `curvaDesdeMap` viejo y la curva nueva queda sin sus primeros puntos hasta reabrir.
- Fix (2026-10-03): `aplicarCurvaFirmware` — epoch nuevo sin "continuar" con `resp.desde > 0` (el poll pidió desde el `curvaDesdeMap` de la horneada anterior, p. ej. si falló el resync al abrir): descarta `resp.pts`, historial vacío, `curvaDesdeMap` y `CURVA_META.desde` = 0 con el epoch nuevo; el próximo poll trae la curva entera. Reusa la rama de "continuar" (`descartarFetch`). Cierra el pendiente del fix anterior.
- Fix (2026-10-04): `normalizarSignosRampa` simétrica en ProgramasPage — además de pasar a negativa la velocidad cuando la temperatura baja, pasa a positiva cuando sube (antes un paso leído con rampa negativa quedaba con signo equivocado al subirle la temperatura y el firmware lo daba por cumplido al instante). Temperatura igual, temperatura 0 o velocidad 0: sin cambio. Misma regla que `normalizarSignosPasos` del firmware.
- Fix (2026-10-05): teórica tras reapertura post-corte usa el `tempInicio` original — `calcularYGuardarCurva` rama `!esNuevo`: `tempMismaHorneada` = `s.tempIniciosMap[hornoId]` del snapshot previo al resync, solo si `epochPrevio === epochNuevo`. En el `else if (primerTemp !== null)` (al que se cae cuando `huboRebase` anula `mismaHorneada`) la prioridad pasa a `curvaMeta.tempInicio ?? tempMismaHorneada ?? primerTemp`; antes, sin curvaMeta, anclaba en `primerTemp` (temperatura al reanudar) y la teórica arrancaba desplazada. Epoch distinto o `tempIniciosMap` vacío: igual que antes.
- Fix (2026-10-05): conservar `tempInicio` al reabrir con proceso activo — la rama `prev === null && actualActivo` (procesoMs > 0) llama `clearCurvaTeorica()` antes de `calcularYGuardarCurva(false)`, que nullea `tIniciosMap`/`tempIniciosMap`: `tempMismaHorneada` llegaba siempre null en reapertura en frío. `tempInicioPreviaRef` (HornoPage) captura `tempIniciosMap[hornoId]` antes del clear (solo modo programa; si no, null); `calcularYGuardarCurva` lo consume (lo pone en null antes del resync, cubre todas las salidas) y lo usa como fallback de `s.tempIniciosMap` con la misma condición de epoch igual. En el `else if (primerTemp !== null)` espera hasta 3 s (12 × 250 ms) a que llegue `curvaMeta` si todavía es null. Prioridad sin cambio: `curvaMeta.tempInicio ?? tempMismaHorneada ?? primerTemp`. Nota: por el mismo clear, `anclaCacheada`/`mismaHorneada` nunca dan true en esta ruta (único llamador con `esNuevo=false`).
- Feat (2026-10-06): estado `alarma_sensor` (firmware 3.6.4, corta el horno si falla la termocupla) — `EstadoHorno` y `TipoNotif` suman `'alarma_sensor'`; HornoPage: entra en `actualInactivo` (snapshot + fetch final de curva, igual que `alarma_critica`), notif → toast error con `notif.msg` (fallback "Sensor de temperatura con falla"), banner rojo fijo sin botón ("FALLA DE SENSOR — Horno detenido. Revisar termocupla antes de volver a encender.", se resetea en el controlador con UP+DOWN), LED de estado rojo "Falla de sensor" vía `esFallaSensor` (no entra en `finalizadoOK`); HistorialPage `MOTIVO_INFO.alarma_sensor`; historialService `motivoDesdeEstado`: estado 8 → `alarma_sensor` (el firmware manda `estado` 2 por compat y `motivo` tiene prioridad). Firmware viejo: sin cambios.
- Fix (2026-10-11): evitar que Chrome traduzca la webapp — la traducción automática reemplaza los nodos de texto por `<font>` y React sigue actualizando el nodo viejo: la temperatura grande quedaba congelada en 0 y los textos salían traducidos ("En línea", "Resiste. ENCENDIDO") en Samsung A07 / Chrome Android. Causa de fondo: `index.html` declaraba `lang="en"`. "Reiniciar app" no lo resuelve por sí solo (la traducción es del navegador, no del estado de la app). `index.html`: `<html lang="es-AR" translate="no">`, `<meta name="google" content="notranslate">`, `#root` con `translate="no"` y `class="notranslate"`. `vite.config.ts`: manifest `lang: 'es-AR'`. `src/main.tsx`: `protegerContraTraduccion()` (después de restaurar credenciales, antes del render) — si `<html>` tiene `translated-ltr`/`translated-rtl` o aparece un `<font>` dentro de `#root` (chequeo inicial + MutationObserver), recarga una vez; anti-bucle con `sessionStorage['@ceramientas_retraduccion_ts']` (no recarga si hubo otra hace < 5 min, ni si sessionStorage falla).
- Fix (2026-10-12): HistorialPage — varias entradas abiertas a la vez y choque de id. `expandido` pasa de `string | null` a `Set<string>` (`alternarExpandido`; no se persiste, al volver a la pantalla todo colapsado). historialService: `asignarIdsUnicos()` en `getHistorial` (antes de filtrar borrados) — primera ocurrencia de un timestamp conserva `id = String(timestamp)` (compat con borrados ya guardados), las siguientes `${timestamp}#${n}` en el orden recibido; borrados se filtran por `r.id`; `deleteHistorialItem(hornoId, id)`. Antes dos entradas con el mismo timestamp (p. ej. "Sin fecha") se abrían juntas, duplicaban key y al borrar una se ocultaban ambas. Limitación: el sufijo depende de la posición — si entra una horneada nueva con el mismo timestamp que una ya borrada, los ids se corren.
- Feat (2026-10-12): ProgramasPage — casilla CONO por etapa. `src/utils/conos.ts`: `CONOS_ORTON` (Orton autosoportados, 60 °C/h, cono 022 a 9 = 590–1260 °C; conos como string, "06" ≠ "6") y `conoDeTemperatura(t)` (coincidencia exacta o null). Estados `editPasos`/`nuevoPrograma` suman `conoModo: boolean[]` alineado por índice igual que `velTexto` (abrir edición, nuevo, agregar/quitar paso, rellenos). Columna CONO (checkbox, `w-8`) entre Vel y Temp en ambos modales; marcada → `SelectorCono` (`<select>`) en lugar del input Temp, que llama a `editarPaso`/`editarNuevoPaso('temperatura')`; sin coincidencia exacta queda en "Cono…" y la temperatura no cambia hasta elegir. Solo UI: se guardan grados, el cono no se persiste ni se envía al horno. Lista de programas: ` (cono X)` en gris junto a la temperatura del paso cuando coincide exacto. Filas de los modales pasan de `gap-2` a `gap-1.5`.
- Fix (2026-10-12): HornoPage — tarjeta de zona muestra la falla en vez de "-999". `EstadoZona.fz?` (0 normal, 1 termocupla abierta, 2 alarma sensor, 3 sobretemperatura). Zona online con `fz > 0` o `temp <= -900`: sin temperatura numérica, texto rojo chico ("Termocupla abierta" / "Alarma de sensor" / "Sobretemperatura"; `fz` ausente, 0 o desconocido → "Sin lectura") y borde rojo; Resist. ON/OFF sigue debajo. Zona offline y tarjeta de horno único sin cambios. `mapearEstado` (mqttService) y `fetchEstadoFresco` ya pasan `zonas` entero, `fz` llega sin tocar nada.
- Feat (2026-10-13): teórica inmediata desde curvaMeta al abrir en frío — `calcularYGuardarCurva` rama `!esNuevo`: antes de `resincronizarCurvaReal` espera hasta 1 s (4 × 250 ms) a `curvaMeta` y, si trae `tempInicio` numérico, aplica la teórica provisional (nombre, tempFinal, pasos de meta) con ancla `tCapture − procesoMs`. Tras `setCurvaTeorica` restaura `tIniciosMap[hornoId]` al valor previo y quita el punto de origen sembrado si el historial estaba vacío (vía `useHornoStore.setState`), para que re-base y merge de microcorte del resync vean lo mismo que antes; el gráfico usa `tInicio`/`puntosTeoricos` top-level. Al terminar el resync se aplica la teórica corregida como antes. Espera post-resync por curvaMeta baja de 3 s a 1 s. `aplicarDesdeMetaSiDisponible` se declara antes del bloque `!esNuevo`; `if (yaHayAncla && !provisionalAplicada) return`. Efecto visible: la teórica puede correrse hasta ~1 min al llegar el ancla real (`procesoMs` viene en minutos enteros).
- Fix (2026-10-13): `aplicarCurvaFirmware` descarta respuestas /curva tardías — con mismo epoch, si `resp.desde !== curvaDesdeMap` vigente (`desdePrevio`) sale sin tocar nada. Caso: poll incremental emitido antes de `reemplazarCurvaCompleta` (resync) que llega después con `desde` viejo; sus puntos se agregaban al final (tiempo menor al anterior), `curvaDesdeMap` retrocedía y los polls siguientes duplicaban páginas. El guard va después del bloque de microcorte (`resp.total < desdePrevio`) y del de `pts` vacío, antes de armar `prev`/`combinado`; `rebasarCurva` y la lógica de epoch nuevo/"continuar" sin cambios. Depende de que el firmware devuelva en `desde` el mismo valor pedido.
- Fix (2026-10-13): curva real sin "escalera" — el firmware sella `m` en minutos enteros y en rampa rápida caen 4-5 puntos con el mismo `t`: se dibujaban en el mismo x (escalones, puntos hasta 1 min antes de su hora real, real por encima de la teórica). `src/utils/espaciarPuntos.ts`: `espaciarMismoMinuto(pts)` (pura, no muta) reparte las corridas consecutivas con igual `t` — corrida completa: punto k de n en `t + k × (ventana / n)`, ventana = mín(60 s, `t` de la corrida siguiente − `t`); última corrida: espaciado de la corrida anterior (sin anterior 10 s), y si llegara a sumar 60 s usa 60 s / n. HornoPage: `puntosGrafico` (`useMemo`) va a `CurvaGrafico puntos=`. Solo al dibujar la curva en vivo: store, localStorage, snapshot e informes siguen con los datos crudos.
- Fix (2026-10-13): espaciado también en el snapshot + red de seguridad — CurvaGrafico: `snapPuntos` (`useMemo` sobre `[snapshot]`) pasa `snapshot.historialTemp` por `espaciarMismoMinuto`; `puntosEf = modoSnapshot && snapPuntos ? snapPuntos : puntos` (la curva ya no vuelve a la "escalera" al terminar la horneada). `espaciarMismoMinuto`: con `pts` null/undefined o menos de 2 puntos devuelve `pts` tal cual; cuerpo en try/catch, ante error devuelve `pts` sin cambios. El snapshot guardado sigue crudo.
- Fix (2026-10-23): `downsamplePorBuckets` (hornoStore) — si en un bucket colapsan n > 1 puntos con el mismo `t` (minuto entero del firmware), el que queda se corre `(n−1)/n × 60 s` dentro del minuto; evita la curva real adelantada ~1 min respecto de la teórica.
- Feat (2026-10-23): conos Orton con curva 150/60/15 °C/h (`conos.ts`, ProgramasPage) y vinculación única por código de 4 dígitos (LoginPage; `descubrirHornosMQTT` acepta `cortarSi` para terminar al encontrar el sufijo; App.tsx quita `onVinculadoSinInternet`). Ver sección "Vinculación".
- Feat (2026-10-25): /curva suma `f` (curvaFactor); store guarda `curvaFactorMap` y lo persiste en `CURVA_META`; si `f` cambia con mismo epoch (y `resp.desde === desdePrevio`), `desde=0` y relee (igual que microcorte, historial intacto); sin `f` vale 1. `resincronizarCurvaReal` pasa la `f` de la primera página a `reemplazarCurvaCompleta`; `resetHistorial` deja `f=1`.
- Fix (2026-10-28): curva real sin recta falsa tras salto de reloj del equipo — `realPath` (CurvaGrafico) abre subtrazo `M` cuando entre puntos consecutivos hay > 10 min (`MAX_HUECO_REAL_MS`) o `t` retrocede; también en modo snapshot (`puntosEfFilt` ya incluye `snapPuntos`). Solo dibujo: store, localStorage, snapshot e informes intactos. Causa: firmware reanudó con reloj malo (0h16 → 4h00) y `rebasarCurva` trasladó los puntos viejos conservando el minuto de programa, dejando un hueco que se unía con `L` (recta plana a 440 °C entre 0:12 y 4:03). HornoPage `calcularYGuardarCurva`: `console.warn('[ANCLA_DIVERGE]')` cuando hay mismo epoch (`tempMismaHorneada` no null) y `curvaMeta.tempInicio` difiere > 15 °C del `tempInicio` guardado; solo log, prioridad del ancla sin cambios. Sin compilar.
- Feat (2026-10-29): ProgramasPage.ejecutar pide `confirm()` si hay horneada activa (`esProcesoActivo` sobre `estados[hornoId]` fresco del store): "Hay una horneada en curso. Ejecutar reinicia el reloj. ¿Continuar?"; con LED Offline (sin respuesta reciente) pide otra confirmación (no se sabe qué hace el horno). Cancelar no publica ni toca `STORAGE_KEYS.ULTIMO_PROG`. La regla del LED se extrajo a `src/utils/conexion.ts` (`calcularEstadoConexion`, ventanas MQTT 60 s / HTTP 30 s) y la usan HornoPage y ProgramasPage. ConfigPage: "Ver últimos reinicios" suma "Reanudaciones" desde `rec` de la misma consulta GET /info (`traducirRec`: M/R/N/Z con inicio, reloj guardado, reconstruido, etapa = p+1, última, ahora, fuente; entrada `F o<origen> …` = "Arranque nuevo"; NA = "sin dato"; entrada desconocida se muestra cruda; firmware sin `rec` no muestra nada). `traducirReset` entiende las migas de 3.6.7 `watchdog(etapa/releON+12345ms)*`: "watchdog · último paso: <etapa> · relé ON/OFF, <seg> s desde el último cambio" (etapas de `nombreEtapaLoop`: display, wifi, http, sensor, espnow, control, nvs, rele, ninguna). El formato de la entrada `F` de 3.6.8 no está en el firmware de esta carpeta: se asumió el de la tarea. Sin compilar.

- Feat (2026-10-29): aviso de cuelgue por LWT (reemplaza la versión de 46a263a: wildcard + handler global + `onlineMap`). El firmware nuevo publica `ceramientas/{hornoId}/online` retenido ("1" online, "0" offline por LWT del broker: ESP32 colgado, sin WiFi, sin internet o sin luz; ~90 s; no distingue causa). `mqttService`: `subsOnline` (topic → callback `'online'|'offline'`), `suscribirOnline(hornoId, cb)` qos 1 con función de baja, resuscripción en el handler `connect` (cubre `detenerMQTT`/`iniciarMQTT`), ramo `/online` antes del de estado (payload vacío u otro se ignora). `hornoStore`: `onlineMQTT: Record<hornoId, { estado, desde }>` + `setOnlineMQTT` (sin cambio de estado no toca `desde`; no se persiste; sin clave = desconocido). HornoPage: suscripción en su propio effect (baja al desmontar o cambiar de horno); con `offline` continuo > 20 s (tick de 5 s, intervalo limpiado), `mqttConectado` true (si la app perdió MQTT el retenido puede ser viejo) → banner rojo "El horno perdió conexión (WiFi, corte de luz o cuelgue). Último dato hace N min." (N de `ultimoRespuestaAt`; 0 = "sin datos") + "Había horneada en curso: verificar el horno." si `esProcesoActivo`; un único toast al pasar a offline y otro "Horno volvió a conectar" al volver "1" (solo si se había avisado). Firmware viejo (sin topic) = sin clave = cero cambios visibles. NO se tocó: versiones, ancla de curva, `rebasarCurva`, CurvaGrafico, `conexion.ts`, LED Offline. Sin versión. Sin compilar. ConfigPage: tipos de `rec` M/R como "Reanudación con diferencia de temperatura chica/grande".

- Fix (2026-10-29): ProgramasPage.ejecutar ya no envía `ejecutar:<idx>` con horneada activa. Firmware 3.6.7 lo IGNORA si hay horneada en marcha (antes reiniciaba reloj y `temp_inicio`), así que el `confirm()` "Ejecutar reinicia el reloj" mentía: el usuario confirmaba y no pasaba nada. Ahora, con `esProcesoActivo` sobre el estado fresco del store: `alert` "Hay una horneada en curso. Para ejecutar otro programa, detené primero la horneada.", sin publicar y sin tocar `STORAGE_KEYS.ULTIMO_PROG`. Sin proceso activo y con `calcularEstadoConexion` = offline: `confirm` "Sin respuesta reciente del horno. Si hay una horneada en curso, el horno ignora el comando. ¿Enviar igual?". Único emisor de `ejecutar:` en la app (revisado: ConfigPage manda setconfig/restaurar_predef/ota_forzar_url, HornoPage solo continuar/detener/silenciar/cancelar_alarma/confirmar_termocupla). Sin versión. Sin compilar.

- Fix (2026-10-29): ProgramasPage.ejecutar usa `esProgramaActivo` (ejecutando/rampa/meseta) en vez de `esProcesoActivo`: el firmware 3.6.7 solo ignora `ejecutar:` con `directo==0`, así que Conexión Directa ya no bloquea el comando. Sin versión. Sin compilar.

- Feat (2026-10-29): export completo desde el controlador + registro de eventos. `prepararExportacion` (preparaExport.ts), llamada por `exportar()` de HornoPage antes de armar el .txt: (1) pagina `/curva` con el mismo loop que `resincronizarCurvaReal` (extraído a `paginarCurvaCompleta` en hornoService) y lo fusiona con `rebasarCurva` + `reemplazarCurvaCompleta` del store (sin merge paralelo; ancla y rebase intactos) SOLO si el epoch del equipo coincide con `curvaEpochMap` (misma horneada); si no (otra horneada / epoch inválido / RAM vacía / sin respuesta) no toca nada. Tope 5 s (flag `cancelar` corta el paginado y evita aplicar tarde); sin respuesta exporta con datos locales. El snapshot completado se re-guarda (programa y teórica intactos; la teórica se traslada si el rebase movió el ancla). (2) `limpiarPuntos`: ordena, deja un punto por minuto repetido (el último), descarta no finitos. (3) AVISOs: no se pudo completar (con motivo), "N puntos completados desde el controlador", "datos incompletos. Datos terminan en minuto X, T grados. Horneada pudo seguir. No declarar etapa no alcanzada." (solo si no se completó y el snapshot no tiene `terminada`), huecos > 3 min (con los eventos corte/reinicio del tramo si se pueden ubicar), "Minuto de horneada no incluye tiempo apagado" si hubo corte o hueco. `Snapshot.terminada?` lo setea `guardarSnapshot` (estado terminal al guardar). Estado del último tramo con datos incompletos = "datos incompletos" (nunca "no alcanzada"); pasos siguientes también. (4) Eventos: `getEventosCompletos` (`GET /eventos?desde=N`, firmware con registro persistente) → bloque "EVENTOS DE LA HORNEADA (hora, minuto, tipo, temperatura, etapa, detalle)" antes de DATOS; la hora sale del `epoch` del evento ("sin hora" si 0), ordenados por seq y sin idénticos repetidos; línea "Minuto 0 = dd/mm/aaaa hh:mm" con el ancla (t0/epoch de /curva) y aclaración del desfase de DATOS; sin eventos → AVISO "Eventos no disponibles". No se piden eventos si el equipo no respondió ni si ya tiene otra horneada. Ambos prompts suman la regla de datos incompletos y la guía de lectura de EVENTOS (cuelgue vs corte, no inventar causas). HornoPage: al montar consulta `/eventos` y, si `hora_valida` es falso, manda `POST /hora` con la hora del celular (`postHora`; el firmware la ignora si ya tiene NTP). Sin compilar.
- Fix (2026-10-29): informe por etapa con ventana a mitad de programa también en modo `programa` — `ajustarVentana()` (exportarInforme.ts): si el primer dato real se aleja > 15 °C de la temperatura de arranque de la teórica (`curvaMeta.tempInicio` = `temp_inicio` del firmware) o llega > 10 min después de su origen, la ventana arrancó a mitad del programa: reusa `alinearInicioPrograma` (o ancla en el primer dato si está dentro del paso 1), recalcula la teórica desde ahí, marca los pasos previos "previa a la ventana", usa "DURACION RESTANTE" y agrega AVISO con la temperatura de inicio que no coincide. Origen del 402 documentado en CLAUDE.md del firmware (hallazgo 2026-10-28: `ejecutar:` repetido pisaba `temp_inicio`; guardado desde 3.6.7). Antes, la teórica anclada en 402 hacía que el paso 1 (→150) saliera "no alcanzada" y los pasos 2-4 "sin datos". Sin compilar.

- Fix (2026-12-05): punteado en huecos, línea verde, demora de curva. CurvaGrafico: `reconstruidoPath` dibuja la teórica punteada antes del primer punto real y además en cada hueco > `MAX_HUECO_REAL_MS` que `realPath` deja cortado (de un extremo real al otro pasando por los nodos teóricos del medio); ya no devuelve '' si el primer real coincide con el inicio teórico. HornoPage: `tEje = puntosTeoricos[0]?.t ?? tInicio` para la línea "ahora" (`setXAhora`), porque la teórica provisional deja `tIniciosMap` en null y el `setHorno` de `getConfig` pisaba `tInicio` con null; `resyncEnCursoRef` (contador en `resincronizarCurvaReal`, try/finally) frena los polls incrementales de `/curva` mientras corre el resync; consulta `/eventos` para la hora del equipo diferida 30 s (cleanup con `clearTimeout`). hornoService `paginarCurvaCompleta`: logs `[CURVA_PAG]` con puntos, total y ms por página (warn si falla). Sin versión. Sin compilar.

- Feat (2026-12-05): inicio programado. El equipo (firmware con `/programado`) espera la hora y arranca solo; la app solo agenda. `types/horno.ts`: `EstadoMQTT.programadoInicio?`/`programadoIdx?` (mapeados de `pi`/`pp` MQTT y `programadoInicio`/`programadoIdx` HTTP, sin default: undefined = firmware sin soporte, no se muestra nada nuevo); `TipoNotif` suma `programado_ok`/`programado_fallo`. hornoService: `postProgramado(hornoId, idx, inicioEpochSeg, acepta)` y `deleteProgramado(hornoId)`. `src/utils/programado.ts`: `pasoActivo`, `pasosEfectivos`, `duracionMinutos`/`duracionTotal` (movidos de ProgramasPage, misma salida), `proximaOcurrencia` (hoy o mañana con `setDate` si faltan < 2 min), `inicioValido` (2 min a 24 h − 2 min), `formatearDiaHora` (Hoy/Mañana/dd/mm, 24 h), `mensajeErrorProgramado`. ProgramasPage: con soporte, botón "⏰ Programar" junto a "🔥 Ejecutar"; bloquea si `esProcesoActivo`; modal con `<input type="time">`, arranque/fin estimado, aviso de agenda previa y texto fijo; al confirmar recalcula la hora, manda `acepta=false`; `sin_hora` → `postHora` con la hora del celular y un reintento; `requiere_aceptacion` → paso de riesgo (sin Seguridad Extra) con checkbox y "Programar igual" (`acepta=true`); éxito guarda `ULTIMO_PROG`, estado optimista y alert. `ejecutar()` pide confirm si hay agenda (se cancela al ejecutar). HornoPage: banner ámbar "⏰ Inicio programado" entre LEDs y temperatura (nombre, día/hora, fin estimado si el programa está cargado con pasos, "Hora cumplida" si pasó la hora) con "Cancelar programación" (`deleteProgramado` + estado optimista; error → toast) y "Arrancar ya" (confirm + confirm extra si LED Offline, guarda `ULTIMO_PROG`, `enviarCmd('ejecutar:idx')`: **HornoPage ahora también envía `ejecutar:`**, antes solo ProgramasPage); toasts de `programado_ok`/`programado_fallo`. No se tocó ancla, teórica, resync ni CurvaGrafico. Build OK, sin probar en horno.
- Fix (2026-12-06): inicio programado ya no salta a mañana en silencio. `proximaOcurrencia` se reemplaza por `resolverInicio(hhmm, ahora)` en programado.ts: hoy si falta ≥ 3 min (borde incluido), `{error:'muy_cerca'}` entre ahora−30 min y ahora+3 min, mañana (`manana:true`) si pasó hace más de 30 min; `esHoy(ms)` exportada. ProgramasPage: error rojo y botón deshabilitado con `muy_cerca`, bloque ámbar "Es para MAÑANA, no para hoy." y botón "Programar para mañana HH:MM", línea "Arranca:" en el paso de riesgo, re-render cada 15 s con el modal abierto, y `enviarProgramado` recalcula y rechaza si cambió el día calendario respecto de lo mostrado. HornoPage: día en ámbar fuerte en el banner si el inicio no es hoy.
- Fix (2026-12-09): no guardar programas con horneada en curso + teórica en arranque en caliente. El firmware pisa `pasosPrograma` (RAM viva) al guardar otro programa (`helperPostPrograma`, `guardar_prog`) y en `restaurarPredefinidos`; la PWA lo bloquea para cubrir firmwares sin actualizar. `src/utils/guardaHorneada.ts`: `useGuardaHorneada(hornoId)` → `enCurso` / `puedeEscribir(preguntaOffline)` (alert con `esProgramaActivo`, confirm con LED Offline). Suscribe `/estado` mientras la pestaña está abierta SIN escribir en el store (el estado del store solo se actualiza con HornoPage montada). ProgramasPage: guarda en `guardarPasos`/`guardarNuevo`, botones Guardar/Crear deshabilitados, aviso arriba. ConfigPage: misma guarda en Restaurar predefinidos. Borrar NO se bloquea: `helperDeletePrograma`/`borrar_prog` solo escriben EEPROM, no tocan la RAM. `calcularCurvaTeorica` saltea las etapas iniciales ya cumplidas (regla de `calcularPasoParaTemperatura`, tolerancia 2 °C; si todas, queda la última). Pendiente: `calcularResumenEtapas` (exportarInforme.ts) no saltea esas etapas → en arranque en caliente el informe marca el paso 1 "no alcanzada" y los siguientes "sin datos". Build OK, sin probar en horno.
- Fix (2026-12-09): ejecutar/programar con estado vivo, borrar bloqueado con horneada, informe en arranque en caliente. `useGuardaHorneada` suma `leer()` (estado, `programadoInicio` y conexión al momento del click), `programadoInicio`, `anotarProgramado()` y `msgEnCurso` opcional en `puedeEscribir`. ProgramasPage: `ejecutar()`, `abrirProgramar()` y `enviarProgramado()` (chequeo nuevo al confirmar, `esProcesoActivo`) dejan de leer el estado congelado del store; textos y confirms sin cambio. `borrarPrograma` bloqueado con horneada de programa (confirm propio con LED Offline; botón Borrar deshabilitado): borrar el programa en marcha impide reanudar tras un corte. `primerPasoPendiente()` (curvaTeorica.ts) es la única regla de salto; `calcularCurvaTeorica` suma `saltearCumplidas` (false cuando el informe ya eligió `pasoInicial`: ventana a mitad de programa sin cambios). `ajustarVentana`: datos desde el arranque en caliente → `pasoInicial` según esa regla, etapas saltadas "previa a la ventana", `arranqueCaliente` con AVISO propio. Cierra el pendiente anterior. Fuera de HornoPage ninguna otra pantalla lee el estado del store. Pendiente: "Forzar instalación por URL directa" (`ota_forzar_url`) no tiene guarda ni en la app ni en el firmware V3_6_0 → reinicia el equipo con horneada en curso. Build OK, sin probar en horno.
- Feat (2026-12-09): curva completa en arranque en caliente + guarda al instalar firmware. `calcularCurvaPrograma` (curvaTeorica.ts): si la regla de salto saltea etapas, antepone el programa desde 20 °C (origen con `calcularT0Virtual`, ahora sin saltear); desde el ancla es igual a `calcularCurvaTeorica` y ese punto lleva `PuntoCurva.ancla`. Sin salto devuelve lo mismo. La usan HornoPage (curvaMeta y match) y hornoStore (rebase y las 3 restauraciones desde `AnclaStorage`); `tIniciosMap`/`tempIniciosMap` siguen siendo el arranque real. `puntosTeoricos[0]` pasa a ser el origen virtual (eje y tiempos del gráfico cuentan desde ahí). `exportarInformeHorneada` recorta con `curvaDesdeArranque` → informe sin cambios. CurvaGrafico: el punto `ancla` no es nodo (sin círculo ni etiqueta); legend "Sin datos" cuando hay tramo reconstruido. ConfigPage: "Actualizar firmware" e instalación por URL directa bloqueadas con proceso activo (`esProcesoActivo`, incluye Conexión Directa), confirm propio con LED Offline; `useGuardaHorneada` suma `enProceso` y predicado opcional en `puedeEscribir`. Cierra el pendiente de `ota_forzar_url` en la app (el firmware sigue sin guarda). Build OK, sin probar en horno.
- Feat (2026-12-09): ProgramasPage — con horneada en curso (`enCurso` de `useGuardaHorneada`) quedan deshabilitados y en gris Ejecutar, Programar, editar (✎), borrar (🗑) y "+ Nuevo". El cartel y la lista siguen igual; las guardas al click no cambian (red de seguridad por estado viejo). Build OK, sin probar en horno.
- Feat (2026-12-09): edición selectiva de programas con horneada en curso (firmware ≥ `FW_MIN_GUARDA_SELECTIVA` = '3.6.10', constants.ts; `versionAlMenos` en `src/utils/version.ts` compara por números). `useGuardaHorneada` suscribe `curvaMeta` (idx en marcha), pide la versión a `GET /info` en cada horneada (la `version` del store es la del día de la vinculación; reintento cada 15 s) y expone `puedeEscribirPrograma(idx)` (lee refs, sirve para render y click) y `guardaSelectiva`. Con firmware nuevo e idx conocido: bloqueados el programa en marcha y los predefinidos 0-3; el resto se edita y borra, y "+ Nuevo" queda activo. Firmware viejo, versión o idx desconocidos: bloquea todo como antes. Ejecutar, Programar y Restaurar predefinidos sin cambios. Build OK, sin probar en horno.
- Fix (2026-12-09): CurvaGrafico — el eje X usa todo el ancho en programas cortos. Con teórica `tMaxDatos` = max(fin teórico, fin real) + 3% del ancho (`MARGEN_FIN`), sin el piso de `MIN_WIN_MS` (10 min), que sigue solo sin teórica. Una horneada de 4 min pasa de ocupar 40% a 97%; las largas quedan igual salvo el 3% de aire a la derecha. Eje Y, zoom, pan y reset sin cambios. Build OK, sin ver en pantalla.
- Fix (2026-12-09): la teórica del gráfico se re-ancla en cada cambio de etapa real. El firmware avanza de etapa a objetivo menos 2 °C, y la rampa siguiente parte de la temperatura real: la real quedaba siempre arriba. `ajustarTeoricaPorEtapas(pasos, teorica, real)` (`src/utils/teoricaPorEtapas.ts`, pura) rehace la curva desde el ancla tomando cada cruce de la curva real (usa `TOLERANCIA_TEMP`, ahora exportada); sin cruces es igual a `calcularCurvaTeorica`. En cada cambio sin meseta agrega un punto en la temperatura real del cruce. Solo dibujo (HornoPage `puntosTeoricosGrafico` y CurvaGrafico en modo snapshot): store, snapshot, informe, `xAhora`, `tEje` y meseta restante siguen con la teórica cruda. Probado con curva sintética y build; sin ver en pantalla.
- Fix (2026-12-09): la teórica ajustada marca puntos auxiliares sin círculo ni tick. `PuntoCurva` suma `intermedio` (fin de rampa cortada, y arranque de la rampa siguiente cuando se llegó tarde) y `objetivo` (arranque de la rampa siguiente cuando se llegó antes: es el nodo de la etapa y el tick del eje Y usa ese valor). CurvaGrafico excluye `ancla` e `intermedio` de nodos y ticks. Tiempos, temperaturas y línea sin cambios. Probado con curva sintética y build; sin ver en pantalla.
- Feat (2026-12-10): ConfigPage — interruptor "Avisos sonoros" (silencia el buzzer en inicio, etapas y fin; las alarmas suenan siempre). `ConfigHorno.sonidoAvisos?` (ausente en GET /config = firmware sin soporte → estado `null`, la fila no se muestra). Se guarda con "Guardar configuración": `guardarParams` suma `,sonido=1|0` a `setconfig` y lo verifica releyendo /config como los demás campos. Permitido con horneada en curso. Requiere firmware 3.6.11. Build OK, sin probar en horno.
- Fix (2026-12-13): meseta falsa en la teórica del gráfico. Con Mixta (P3 → 850 °C y P4 → 950 °C sin meseta) la línea azul mostraba ~9 min planos en 850 °C que el programa no tiene, cuando el horno llegaba tarde al objetivo. `ajustarTeoricaPorEtapas`, rama "llegó tarde" (`tFin > tProg + 1000`): ya no dibuja el nodo en `tProg` ni el plano hasta `tFin`; un único punto `{ t: tFin, temp: objetivo }` (nodo normal, la rampa llega al objetivo recién en el cruce). La meseta del paso cuenta desde `tFin`, la rampa siguiente arranca en la temperatura real del cruce (punto intermedio existente); "llegó antes" y sin cruce sin cambios. CurvaGrafico no necesitó cambios (nodos/ticks filtran `ancla`/`intermedio`). Solo dibujo. Sin compilar.
- Fix (2026-12-13): el final de la curva no se bajaba si la app no estaba conectada. Evidencia (horno Seg. Extra, 13/12): el controlador tenía 1131 puntos (8 páginas de 150 de /curva); la app, 150 (hasta 177 °C), snapshot `directa` con `terminada` falso y `curva_meta` con epoch 0 (horneada "sin fecha"). Causas: (a) HornoPage no pedía nada al equipo si ya había snapshot o historial, y `CURVA_RECUPERACION`/`CURVA_FINAL` pedían UNA sola página; (b) `preparaExport` cortaba TODA la paginación a 5 s (por MQTT cada página tardó 0,3–3 s) y descartaba lo bajado; (c) con epoch ≤ `UNIX_MINIMO` devolvía `no_verificable` siempre. Cambios: nuevo `src/utils/completarCurva.ts` — `completarCurvaEquipo` (pagina, verifica, `rebasarCurva` + `reemplazarCurvaCompleta`, re-guarda el snapshot), `completarCurvaAlAbrir` y `bajarCurvaHastaTotal`. `paginarCurvaCompleta(hornoId, opciones)`: tope por página 8 s y global 40 s (`TOPE_PAGINA_MS`/`TOPE_GLOBAL_MS`), y si se corta con páginas ya bajadas las devuelve con `parcial: true` en vez de tirar; `getCurva` acepta `mqttTimeoutMs`. `verificarMismaHorneada`: epoch válido en ambos lados → igual/distinto como antes; si alguno no es válido compara el `t0` del equipo con el guardado (`tIniciosMap` o `CURVA_META.t0`, ±5 min desde 2026-12-13, ver más abajo) y, sin t0 usable, la temperatura del primer punto (±3 °C); sin datos locales vale; si no verifica no toca nada y el AVISO del informe da el motivo. Nunca pisa: si el último punto del equipo no pasa del último guardado y el factor `f` no cambió → `sin_novedad` (no se reemplaza; la fusión de microcorte, que sí extiende, sigue andando). HornoPage, rama `prev === null && actualInactivo` (sin corte de luz pendiente): sonda de una página (total/epoch), verifica y, si el snapshot no está `terminada`, o el total del equipo supera `snapshot.puntosEquipo ?? puntos guardados`, o no hay nada, baja todo en segundo plano (sin tope de 5 s), re-guarda el snapshot con `terminada = true`; `Snapshot.puntosEquipo?` evita rebajar la misma curva en cada apertura. Sin snapshot ni historial: pagina completa en vez de una página. `CURVA_FINAL` pagina hasta cubrir `total`. Texto chico "Completando curva…" mientras baja (frena los polls vía `resyncEnCursoRef`). `preparaExport`: tope de 5 s único reemplazado por 8 s/página y 40 s global; si se corta fusiona lo bajado y avisa "curva completada hasta el minuto X (N de M puntos del controlador)" (marca datos incompletos); el motivo `sin_respuesta` cita los topes reales; eventos mantienen su tope de 5 s. Sin compilar, sin probar en horno.
- Feat (2026-12-13): fechar la horneada cuando el equipo no tenía hora. Evidencia: horneada del 13/12 en Horno Seg. Extra con epoch 0 en /curva y Historial "Sin fecha"; /curva igual trae `t0` (hora del equipo − tiempo de la curva), válido apenas el equipo tiene hora. `completarCurvaEquipo`: con `epoch <= UNIX_MINIMO` y sin `t0` válido manda `postHora(hornoId, ahora)` (el firmware la ignora si ya hay NTP) y relee UNA vez `getCurva(hornoId, 0)` para leer `t0` (solo si el epoch coincide; sin reintentos; si falla se sigue con la verificación por primer punto, sin inventar fecha). Ese `t0` va a `verificarMismaHorneada` y al ancla: gana `t0 × 1000` si la guardada difiere > 5 min (`UMBRAL_REBASE_MS`), si no se conserva la guardada. `Snapshot.fechaDesdeT0?` (persiste también en `sin_novedad`) → `prepararExportacion` agrega "AVISO: fecha de inicio calculada con el reloj del equipo (el equipo no tenia hora al arrancar)". `snapshot.tInicio` sigue siendo el primer punto de la curva (= `t0 × 1000` cuando el primer `m` es 0). HistorialPage: la entrada MÁS RECIENTE (índice 0) sin fecha muestra "≈ DD/MM HH:MM (estimada)" si `fechaEstimadaEntrada` (nuevo `utils/entradaSinFecha.ts`) la valida contra el snapshot: terminado, `tInicio > UNIX_MINIMO × 1000`, tempMax ≥ máx real − 10, nombre igual si el snapshot tiene programa, duración dentro de max(10 min, 10 %); `resolverProgramaDesdeHistorial` reusa `fechaHistorialValida`/`maxTempReal`/`tempMaxPlausible`. Solo dibujo. Sin compilar, sin probar en horno.
- Fix (2026-12-13): build roto por tipos — el literal del catch en `prepararExportacion` (`comp = { estado: 'sin_respuesta', … }`) no traía `fechaDesdeT0` (campo requerido de `ResultadoCompletar` desde 65154fd, TS2741). Agregado `fechaDesdeT0: false`; el otro literal (`resultado()` en completarCurva.ts) ya lo traía.
- Fix (2026-12-13): `TOLERANCIA_T0_MS` de `verificarMismaHorneada` pasa de 60 s a 5 min (igual que `UMBRAL_REBASE_MS` de `rebasarCurva`): el ancla de la app sale de minutos enteros del equipo y puede diferir cerca de 1 min del t0 real, con 60 s una horneada legítima salía `otra_horneada` y no bajaba nada; dos horneadas del mismo horno no arrancan a menos de 5 min.
- Feat (2026-12-13): fecha de la entrada "Sin fecha" del Historial desde el t0 del EQUIPO (antes dependía del snapshot de este navegador, inútil en un celular que no vio la horneada). Evidencia: horneada del 13/12 en Horno Seg. Extra, epoch 0, Historial "Sin fecha". `estimarFechaInicioDesdeEquipo` (completarCurva.ts): solo entrada índice 0 con fecha inválida y sin proceso activo ni corte de luz pendiente (con proceso activo /curva es de otra horneada); `getCurva(id, 0, 8000)`; con epoch y t0 inválidos reusa `sincronizarHoraEquipo` (postHora + UNA relectura de la página 0, extraída de `completarCurvaEquipo`); con t0 válido pide la última página (`total − 1`) y valida con la función pura `curvaCoincideConEntrada` (entradaSinFecha.ts): duración (m del último punto) vs la de la entrada dentro de max(10 min, 10 %) y temperatura del último punto ≤ tempMax + 10 (`duracionCoincide` compartida con la validación del snapshot). Fecha = t0 × 1000, dibujada como "≈ DD/MM HH:MM (estimada)". HistorialPage: `useEffect` en segundo plano (dependencias hornoId y los campos de la entrada 0, cancelado al desmontar); mientras tanto "Sin fecha"; equipo sin respuesta/ocupado/error → respaldo con `fechaEstimadaEntrada` (snapshot); equipo que responde y no valida → "Sin fecha". Solo se dibuja.
- Feat (2026-12-13): teórica al completar la curva. Evidencia: mismo caso (13/12, Horno Seg. Extra), snapshot `directa` sin programa → el gráfico mostraba solo la curva real. `completarCurvaAlAbrir`, con el snapshot resultante `terminada` y `programa === null` (también cuando lo guardado ya estaba completo y sale temprano por "no incompleto"), una vez por horno y sesión (`Set` a nivel de módulo, vale aunque falle) llama a `resolverProgramaDesdeHistorial` (import dinámico por el ciclo exportarInforme → preparaExport → completarCurva). Exige que la temperatura máxima de los pasos del programa quede a ±30 °C del máximo real (en Conexión Directa el equipo nombra la entrada con el último programa elegido); si pasa, `persistirSnapshot` en modo `programa` con el programa, `puntosTeoricos` en el formato de un snapshot normal (`calcularCurvaPrograma` con el primer punto real como arranque; si la curva arranca a mitad del programa queda la teórica alineada del resultado) y las marcas `programaDesdeHistorial`, `programaOrigenSinFecha`, `pasoInicial`, `anclaT`, `anclaTemp` (ahora opcionales en `Snapshot`) para que la exportación siga avisando "programa tomado por nombre". HornoPage: texto gris chico bajo el gráfico "Teórica reconstruida por nombre del programa. Puede diferir si lo editaste después." Si no resuelve, el gráfico queda con la curva real sola. Sin compilar, sin probar en horno.
- Feat (2026-12-13): la fecha estimada del Historial se guarda. Evidencia: horneada del 13/12 en Horno Seg. Extra — la fecha "≈ … (estimada)" salía de la curva del equipo (t0) y se perdía al arrancar la próxima horneada (el equipo reemplaza la curva y la entrada volvía a "Sin fecha"); además se recalculaba, pidiéndole la curva al equipo, en cada apertura. Nuevo `utils/fechasHistorial.ts`: `firmaEntrada(e)` = `programa(trim, minúsculas)|tempMax|kWh|costo|horas|min|motivo` (no usa `id`: depende de la posición), `leerFechasGuardadas(hornoId)`, `guardarFechaEntrada(hornoId, firma, ms)` (no pisa una firma existente; tope 30 = `HIST_MAX` del firmware, descarta las más viejas; todo con try/catch). Clave `STORAGE_KEYS.HISTORIAL_FECHAS(hornoId)` = `@ceramientas_historial_fechas_${hornoId}`. HistorialPage: con fecha inválida y fecha guardada con firma ÚNICA en el historial actual, muestra "≈ fecha (estimada)" sin consultar al equipo (cualquier entrada, no solo la 0); firmas repetidas = ambiguas, no se aplica ni se guarda nada. Solo si la entrada 0 no tiene fecha válida ni guardada se calcula como antes (`estimarFechaInicioDesdeEquipo` y, si el equipo no responde, `fechaEstimadaEntrada` con el snapshot, ahora dentro del efecto) y el resultado se guarda una vez y se refleja con estado local. `deleteHistorialAll` borra también `HISTORIAL_FECHAS`; `deleteHistorialItem` no la toca. Si el equipo devuelve la entrada con fecha válida manda la del equipo. Nada va al equipo.
- Fix (2026-12-13): la fecha estimada del Historial lleva año — `formatearEstimada` reusa `formatearFecha` (es-AR, día, mes, año, hora y minutos; recibe segundos): "≈ 13/12/2026, 12:12 (estimada)".
- Fix (2026-12-13): CurvaGrafico — el botón "↺ Ver todo" pasa de `top-1 right-1` (tapaba el final de una curva que sube, justo al hacer zoom) a abajo a la derecha dentro del área del gráfico, por encima de las etiquetas del eje de tiempo: `right-2` y `style={{ bottom: PAD_BOTTOM + 4 }}`; mismo z-10, `stopPropagation` y comportamiento. Sin compilar, sin ver en pantalla.
- Fix (2026-12-14): se revierte el re-anclaje de la teórica del gráfico (cf3512c, c76a759, b3a3a20). `ajustarTeoricaPorEtapas` se borra; el gráfico dibuja la teórica del programa tal cual, en vivo y en snapshot. Si el horno se atrasa, la real queda por debajo y las etapas siguientes se ven paralelas y desplazadas: es el atraso real, no se disimula. `intermedio` y `objetivo` salen de `PuntoCurva`. Store, snapshot e informes no cambian. Sin compilar.
- Feat (2026-12-14): cursor táctil en CurvaGrafico. Tocar el gráfico pone un cursor en ese instante (inversa de `xp` con la vista actual) y el cartel muestra hora (h:mm:ss, `formatHoraRelSeg`), real, teórica (1 decimal) y Δ interpolados; línea vertical punteada y círculos sobre cada curva. No se oculta solo: se cierra con la "✕" del cartel; tocar otra vez mueve el cursor. Ignora el clic posterior a un pan o pinch (`gestoRecienteRef`, 400 ms). Fuera del rango de la real o de la teórica muestra "—" / omite el dato (ya no se clampa a los extremos); si el cursor queda fuera de la vista por pan/zoom no se dibuja pero el estado se conserva. Antes el cartel siempre mostraba el último punto y se ocultaba a los 6 s. Sin compilar.
- Fix (2026-12-14): ancla de temperatura de horneada nueva — si `resincronizarCurvaReal` no devuelve punto, `tempAncla` usa `curvaMeta.tempInicio` (espera hasta 1 s, número finito entre 0 y 1400) y no `tempCapture` (temperatura mostrada al detectar el arranque); con punto real, sin cambios. Motivo: horneada real del Horno Seg. Extra (Mixta, 1,5 °C/min al primer paso), la teórica del teléfono salía ≈2 min tarde en cada nodo por arrancar en ~27 °C en vez de ~30 °C. No cambia `tAncla` ni la curva real. Sin compilar.
- Fix (2026-12-14): la teórica del gráfico arranca en el primer punto real del equipo (un solo ancla de origen, solo dibujo). Motivo: con el cursor se vio que en una reconexión a mitad de horneada la teórica arrancaba en tempInicio (25,7 °C) y el primer punto real, 1:08 después, ya estaba en 30 °C: la real salía ~1,5 min adelantada en cada nodo (en Chrome, con la teórica arrancando en el primer punto real, coincidía dentro de ±0,3 min). `anclarTeoricaEnPrimerPunto` (`utils/anclaTeorica.ts`, pura) recalcula `calcularCurvaPrograma(pasos, primer.temp, primer.t)`; condiciones: sin `ancla` en la teórica, primer punto real a 0–2 min del origen, diferencia de temperatura ≤ 15 °C y no ya anclada (≤ 1 s y < 0,5 °C); si no, teórica cruda. HornoPage (`puntosTeoricosGrafico`) y CurvaGrafico en modo snapshot. Store, snapshot guardado, localStorage e informes siguen con la teórica cruda. `tCero` (HornoPage: `puntosTeoricos[0]?.t`; snapshot: `puntosTeoricos[0]?.t`) mantiene el cero del eje, el cursor y `xAhora` en el arranque del proceso. Sin compilar.
- Fix (2026-12-14): marcas del eje de tiempo alineadas al arranque (`ticksTiempo(..., baseMs = t0)`: antes caían en minutos del reloj y el texto se redondeaba hacia abajo, la marca "0:02" estaba en 2:36); etiquetas de nodos de la teórica redondeadas al minuto más cercano (`formatHoraRelRedondeado`). Sin compilar.
- Aclaración (2026-12-14) sobre el cambio de ancla de horneada nueva (`f0ad90a`): solo cubre el arranque con la app abierta y sin puntos reales todavía; la hipótesis original (temperatura de arranque mal tomada) no explicaba el caso de reconexión, que se resuelve con el re-anclaje de dibujo de arriba.
- Fix (2026-12-14): se revierte el anclaje de la teórica en el primer punto real (574511b). El horno corta a consigna +2 °C y reconecta a −2 °C: en la meseta de 400 °C de Mixta la real va de 398 a 402 (media 400,5), y en las rampas queda centrada en −2,5 °C respecto de la teórica anclada. La línea que sigue el horno arranca en curvaMeta.tempInicio en el arranque real (25,7 °C → 27,4 °C al minuto 1:08, contra 30 °C del primer punto real: 2,6 °C de diferencia). El sobrepaso inicial y el adelanto de ~1 min en los nodos son histéresis y corte de etapa 2 °C antes; no se acumulan. Se mantienen del commit: marcas del eje alineadas al arranque y nodos redondeados. Sin compilar.

- Fix (2026-12-15): /curva con reintentos, datos finales, reconexión MQTT, Ajustes, Reiniciar app y tolerancia de etapa. Caso real: horno Seg. Extra horneando respondió `{"status":200,"data":}` a /curva; el resync falló una vez sin reintento y el poll siguió cada 5 s, apilando pedidos en la cola MQTT.
  - Reintentos (`utils/reintentos.ts`: 5/10/20/40/60 s): resync al abrir con proceso activo (`resincronizarConReintento`, se cancela por generación: fin, horneada nueva, cambio de horno, desmontaje) y poll incremental (un pedido en vuelo, misma espera ante error, 5 s al recuperar; no corre mientras el resync está pendiente). `getCurva` valida la forma: `data` vacío = error. HTTP 200 ilegible en /curva no cae a MQTT. 503 `sin_memoria` = mismo trato.
  - Datos finales: `asegurarCurvaFinal` (completarCurva.ts, reemplaza `completarCurvaAlAbrir` y `bajarCurvaHastaTotal`) corre al terminar, al abrir con horno inactivo y antes de ejecutar/programar/arrancar ya/actualizar firmware (`resguardarCurvaAnterior`: si no puede bajar, confirm). `Snapshot.terminada` = true SOLO con bajada completa (antes la ponían `guardarSnapshot` por el estado y la apertura aun con bajada parcial); `finalPerdido` = el equipo ya no tiene esa horneada. Store `curvaFinal` ('bajando'/'falta', no persiste) → "Faltan datos finales" + Reintentar. El toast de `fin` espera la bajada (tope 45 s) y avisa si faltan; exportar avisa en pantalla.
  - `Snapshot.epoch`/`idHorneada` identifican la horneada (sobreviven a "Reiniciar app", que borra CURVA_META). /curva `id` y `fin` son opcionales: se usan si vienen (ningún firmware los manda todavía).
  - MQTT: `vigilarEstadoMQTT` (tick de HornoPage) reconecta si no llega /estado del horno activo en 60 s aunque HTTP responda; espera 1, 2, 4, 5 min. Confirmada la hipótesis: con HTTP andando no se hacían pedidos MQTT y el socket congelado se reportaba conectado. Además los eventos de un cliente reemplazado se ignoran (su `close` tardío ponía `conectado = false`) y `detenerMQTT` usa `end(true)`.
  - ConfigPage: getConfig falla → "No se pudo leer configuración" + Reintentar. "Reiniciar app" conserva SNAPSHOT, HISTORIAL_FECHAS e HISTORIAL_BORRADOS de todos los hornos.
  - `TOLERANCIA_TEMP` 2 → 0 (firmware nuevo cumple la etapa a temperatura exacta; con firmware viejo difiere solo en arranque en caliente).
  - Build OK. Probado en Chrome headless con horno HTTP y broker MQTT simulados (tiempos de reintento, bajada parcial, decimación, otra horneada, Ejecutar, Ajustes, Reiniciar app, reconexión). Sin probar en horno.
  - Visto y no tocado: con MQTT mudo y HTTP respondiendo, el LED alterna Local (30 s) / Offline (30 s): el fallback HTTP de HornoPage cuenta desde `ultimoRespuestaAt`, que también actualiza HTTP (pide cada ~60 s) y `VENTANA_LOCAL` es 30 s.

- Fix (2026-12-15): LED fijo en Local con MQTT caído y HTTP andando (cierra el "visto y no tocado" anterior). HornoPage, tick de fallback: si `ultimoVia` es `http` pide `/estado` cada 20 s; con `mqtt` sigue esperando 60 s de silencio. `VENTANA_LOCAL` sin cambios (30 s). Build OK. Probado en Chrome headless con horno y broker simulados: 3 min en Local sin pasar a Offline, temperatura actualizada cada ~20 s, vuelve a Online y deja de pedir por HTTP al volver MQTT. Sin probar en horno.

- Fix (2026-12-16): tolerancia de etapa otra vez en 2 °C, igual que `toleranciaTemp` del firmware (`3fee2fb`). `TOLERANCIA_TEMP` 0 → 2 (curvaTeorica.ts) y el cruce de etapa de `calcularResumenEtapas` (exportarInforme.ts) la usa: subida `>= objetivo − 2`, bajada `<= objetivo + 2`. Build OK, sin probar en horno.

- Fix (2026-12-16): el cruce de etapa de `alinearInicioPrograma` (exportarInforme.ts) usa `TOLERANCIA_TEMP`, igual que `calcularResumenEtapas`. Búsqueda de la etapa y margen de 15 °C sin cambios. Build OK, sin probar en horno.

## Notas arquitectura relevantes

### OTA (ConfigPage)
- `postOTA()` en hornoService.ts: usa `hornoRequest()` con fallback MQTT. Antes era HTTP-only y tiraba "No se pudo encontrar el horno" cuando el horno fue vinculado solo por MQTT (sin IP cacheada).
- `getOTAStatus()`: sigue siendo HTTP-only via `resolverCachedIP()` (sin probe AP) para no agregar 500ms por poll. Si el trigger fue por MQTT y no hay IP cacheada, los 4 polls retornan null y la UI muestra 'current' — pero el OTA SÍ se disparó en el firmware igualmente.
- Polling cada 2s. Si 4 polls sin `enProgreso=true` → no hay update. Si deja de responder tras `enProgreso=true` → reiniciando → done.

### Configurar WiFi (ConfigPage)
- SSID AP firmware: `CERAMIENTAS_` + últimos 4 chars de `hornoId`. Password: `ceramientas`.
- La PAGINA_SETUP está en `GET /` del firmware (no en `/wifi`).
- `GET /wifi` retorna JSON con estado de conexión.
- Flujo: probe AP 800ms → si responde abre `http://192.168.4.1/` → sino LAN IP cacheada → sino instrucciones manuales.

### Edición programas (ProgramasPage)
- Todos los slots (idx 0-43) muestran editar + borrar en la UI — sin distinción visual predefinido/personal.
- A nivel firmware: idx 0-3 solo aceptan `{ tempFinal }` vía POST; idx 4-43 aceptan nombre + pasos completos.
- 44 slots total: idx 0-3 predefinidos, idx 4-43 custom (40 slots). `fetchProgramasOnce` descarta caché con largo ≠ 44.
- Velocidad almacenada en firmware como °C/min × 10. UI muestra y edita en °C/min (float), convierte con `× 10` al guardar.
- Validación temperatura: 30-1260°C en crear y editar (antes 30-1300°C y slotLibre hasta idx 23).
- Tras guardar exitoso: actualiza Zustand store + localStorage (PROGRAMAS_CACHE) sin refetch.
- **Agregar/quitar pasos mid-list** — `agregarPaso()` inserta después del paso con foco activo (`ultimoPasoFocus`, rastreado por `onFocus` en los 3 inputs de cada fila). `quitarPaso()` elimina la fila. Tope: 6 pasos (consistente con firmware `NUM_PASOS=6`). Reset al abrir el modal.
- **Normalización de signos de rampa** — `normalizarSignosRampa(pasos)` corrige signo de velocidad al guardar: si `paso.velocidad > 0` y `paso.temperatura < anterior.temperatura`, flipa a negativo. Se aplica en `guardarNuevo` y `guardarPasos`. Paso 0 nunca se toca.
- ProgramasPage refetchea siempre al montar (sin guard `programas.length > 0`) para evitar estado local obsoleto.
- Antes de ejecutar un custom (idx ≥ 4): re-POST los pasos vía `postPrograma` para garantizar que la EEPROM tiene los datos actuales. El error se traga si falla.
- `STORAGE_KEYS.ULTIMO_PROG(hornoId)` guarda el idx del último programa ejecutado desde la webapp.

### Edición custom por MQTT (resuelto en firmware posterior a 3.6.0)
- **Bug histórico**: `extractStr` del firmware cortaba el valor en la primera `"` literal. En `/req` MQTT el `body` es JSON anidado con `\"` escapados → extraía `{\` → POST /programas/{idx} con `{ nombre, pasos }` devolvía 400 "nombre requerido" siempre vía MQTT.
- **Fix firmware** (sobre base V3_6_0, 2026-09-29): `extractStr` recorre el valor desescapando `\"` `\\` `\n` `\r` `\t`; corta en la primera comilla sin escapar; sin cierre → `""`. JSON sin escapes (HTTP) da el mismo resultado que antes.
- **Hornos con firmware ≤ 3.6.0**: el bug sigue → editar programas custom solo desde LAN o AP (HTTP directo). La webapp mantiene el mensaje de error claro ("necesitás estar conectado a la misma red Wi-Fi") para esos casos.

### Curva teórica — programas custom (HornoPage)
- `STORAGE_KEYS.ULTIMO_PROG` se usa en `calcularYGuardarCurva` para identificar si el programa activo es custom (idx ≥ 4).
- Si es custom: busca SOLO `programas[idxExacto]` para el match (evita falso positivo con predefinido de igual cantidad de pasos y misma tempObj).
- Si el local no coincide con `tempObj` del firmware (estado obsoleto): hace GET /programas al firmware y usa `progs[idxExacto]` de la EEPROM.
- Si es predefinido (idx < 4 o sin ULTIMO_PROG): lógica original — busca en todos los locales, fallback a fetch si no hay match.

### Curva teórica — temperatura de ancla al reabrir (HornoPage)
- Ruta: `useEffect` de estado, rama `prev === null && actualActivo` con `procesoMs > 0` → `clearCurvaTeorica()` → `calcularYGuardarCurva(false)` (único llamador con `esNuevo=false`).
- `clearCurvaTeorica()` nullea `tIniciosMap`/`tempIniciosMap` y borra `STORAGE_KEYS.INICIO`. Por eso, dentro de `calcularYGuardarCurva`, `anclaCacheada`, `mismaHorneada` y `huboRebase` dan siempre false en esta ruta: toda reapertura (con o sin corte) cae al `else if (primerTemp !== null)` o al `else` sin datos.
- `tempInicioPreviaRef` guarda `tempIniciosMap[hornoId]` justo antes del clear (solo modo programa). `calcularYGuardarCurva` lo lee y lo pone en null antes del resync.
- Prioridad de `tempAncla` en el `else if`: `curvaMeta.tempInicio` → `tempMismaHorneada` (map previo o la ref, solo con `epochPrevio === epochNuevo`) → `primerTemp` (primer punto del buffer; tras un corte es la temperatura al reanudar).
- Antes del resync espera hasta 1 s (4 × 250 ms) a `curvaMeta` para aplicar la teórica provisional; después del resync, antes de leer `curvaMeta`, espera otra vez hasta 1 s (4 × 250 ms) si todavía no llegó el retained.
- `tAncla` sale del `tIniciosMap` posterior a `resincronizarCurvaReal` (ya re-basado si corresponde).

### CurvaGrafico (CurvaGrafico.tsx)
- Guard cambiado a `puntosEf.length === 0 && !hayTeoricoEf`: si hay curva teórica calculada pero aún no llegó ningún dato real (programa recién arrancado o app abierta mid-process), muestra el gráfico con solo la curva teórica en lugar de "Sin datos aún".
- `maxTempReal` protegido con `puntosEf.length > 0 ? ... : 0` para evitar `Math.max()` vacío.
- `CartelFijo` (tooltip) no se muestra cuando `puntosEf.length === 0` (evita "Real: 0°C").

### Filtro hornos reclamados en detección (LoginPage)

- `consultarInfoMQTT(hornoId)` en hornoService.ts — consulta `GET /info` vía MQTT con timeout 6s. Retorna `{ ok, nombre, version, reclamado }`. Sin efectos secundarios (no cachea IP, no modifica store).
- `buscarHornos` en LoginPage: el callback de `descubrirHornosMQTT` llama `consultarInfoMQTT` por cada horno encontrado. Solo agrega al listado si `info.ok && !info.reclamado`.
- Si `encontrados.length === 0` → error "No se detectaron hornos". Si `encontrados.length > 0` pero `disponiblesCount === 0` → error "Se detectaron hornos, pero ya están vinculados a otro dispositivo."
- Requiere firmware v3.5.x con campo `reclamado` en `/info`. En firmware anterior, `info.reclamado` es `undefined` → `!info.reclamado` es `true` → todos los hornos aparecen (comportamiento compatble hacia atrás).

### Notificaciones MQTT tipadas (HornoPage)
- `suscribirNotif` conectado al topic `ceramientas/{id}/notif`.
- `corte_luz` → modal continuar/detener con cooldown 30s.
- `rampa_rapida` → modal alerta con comando `cancelar_alarma`, cooldown Infinity.
- `etapa`, `meseta`, `fin`, `alarma_critica`, `alarma_exceso`, `rampa_lenta` → toasts tipados (5s).
- Corte de luz también se detecta por campo `cl` del estado MQTT (sin necesidad de notif).

### Vinculación por AP y reclamado de password (LoginPage)

- `vincularDetectadoAP()` — ruta de vinculación cuando el usuario conecta al AP del horno. Antes solo guardaba el horno con pass derivada. Desde 2026-08-13: llama `postConfigAP()` para hacer el reclamado de password igual que el flujo `vincularHorno`.
- `postConfigAP()` en hornoService — POST /config con `X-Auth: <passDerivada>` y body `{ pass_admin: <passDerivada> }`. Si el firmware responde con `nuevaPass`, la persiste en localStorage (`STORAGE_KEYS.PASS`) antes de llamar `agregarHorno`. Fallback silencioso a `passDerivada` si falla (horno ya reclamado u otro error de red).

### Descubrimiento IP local (resuelto 2026-07-15)

El browser no puede recibir UDP (puerto 5005 que usa el Android). Solución en dos partes:

**Firmware** (`helperGetInfo`): agrega `"ip":"192.168.x.x"` al response de `GET /info` cuando el ESP32 está conectado a WiFi. Si solo está en modo AP, el campo no aparece.

**Webapp** (`hornoService.ts`):
- `resolverIP`: negativo-cachea el fallo del probe AP 60s (elimina 500ms de overhead por request en LAN).
- `verificarHornoMQTT`: si el response de `/info` incluye `ip`, lo cachea en localStorage.
- `hornoRequest`: auto-cachea el IP tras cualquier request HTTP exitoso.
- `refreshIPCache()`: exportada, llama GET /info vía MQTT y cachea el IP sin re-vincular.

**HornoPage**: llama `refreshIPCache()` al montar, en paralelo con `getConfig`. El flujo de uso garantiza que el IP esté cacheado antes de que el usuario llegue a editar programas.

## Pendientes

### Funcionalidad

- **Firmware (próximo lote): retraso en el corte del relé de seguridad** — en modo Extra (`modoSeguridad == 1`), cada `if (modoSeguridad == 1) setReleSeguridad(false)` que sigue a `apagarRele()` abre el contactor de seguridad en la línea siguiente, casi a la vez que el principal (un contactor tarda ~20–50 ms en soltar), y puede cortar con carga. Acordado con Jorge 2026-10-29: abrir el de seguridad 300–500 ms después del principal, sin bloquear el loop (temporizador por `millis()`). Aplicar a todos los cortes: detener, fin de programa, alarmas crítica/sensor/exceso, rampa rápida y contacto pegado. Decisión Jorge 2026-12-15: contacto pegado sin excepción — lleva el mismo retraso que los demás cortes (queda descartada la propuesta de abrir ahí el de seguridad sin retraso).
- **Alertas con la app cerrada** — requieren push-worker. NO está desplegado. El banner LWT avisa solo con la app abierta.
- **Deploy servidor push** (opcional, futuro) — Para integrar push nativo en la webapp, deployar `push-server/` en Fly.io o activar `push-worker/` en Cloudflare Workers Paid ($5/mes). Por ahora las notificaciones funcionan vía ntfy.sh (gratis, sin servidor).
- **Firmware: texto notificación corte_luz** — El mensaje que manda `enviarNotifNtfy()` para `corte_luz` debería indicarle al usuario que abra la app para decidir si continuar o detener el programa. El modal de continuar/detener solo aparece cuando la app está abierta; si está cerrada, la notificación ntfy llega pero no dice qué hacer.

### Ideas futuras (hardware / firmware)

- **Placa de la próxima tanda (alcance acotado, acordado 2026-11-04)** — solo dos cambios de hardware: los 2 relés quedan como contacto libre (COM/NO) y se agrega una salida fija de 5 V/GND en bornera (paso 3,5 mm, con polyfuse de 0,2 A de mantenimiento) para alimentar un SSR a través de un contacto, o para armar el modo Extra con dos contactores sin módulo adicional. Se mantiene el módulo de relés de 2 canales. Orden de bornes propuesto: red, relé 1, relé 2, 5 V/GND, termocupla. No requiere cambios de firmware. Medidas actuales: placa 84×100 mm y plaquita de botones/OLED 84×36 mm, con bordes libres.
- **Placa futura con pantalla táctil (pendiente)** — acá van las mejoras que se dejaron para después: protección de red (fusible radial 1 A 250 V, varistor 7D471K y X2 0,1 µF) pegada a la bornera de red; TVS SMBJ5.0A y ferrite en el 5 V externo; bornes de baja tensión a 3,5 mm; latido (1 NPN + 2 diodos + 2 capacitores) que suelta el relé de seguridad si el ESP32 deja de pulsar un pin desde el core 1 (pide 1 GPIO libre y un pulso en el firmware); relés sueltos en vez del módulo. Ojo con la polaridad: hoy `RELE_ACTIVO_ALTO = false` (módulo activo en bajo). Con un NPN simple sería activo en alto, y un firmware de placa nueva cargado por OTA en una placa vieja dejaría el relé ENCENDIDO en reposo. Usar inversor de 2 transistores y pull-up a 3,3 V para mantener la polaridad, o separar los builds.
- **Supervisor de reset externo con watchdog** (placa nueva) — TPS3823-33 o STWD100. Reinicia el ESP32 aunque el chip se congele. Los cuelgues largos nunca fueron reseteados por el WDT interno: el chip se congela, no es un deadlock de software.
- **Corte de seguridad por hardware independiente** — un cuelgue con el relé ON calienta sin control. Estado 2026-10-29: el modo Extra (GPIO16 + segundo contactor) ya cubre un contactor pegado. Para cubrir también el cuelgue del ESP32: circuito de latido (1 transistor + 1 capacitor que suelta el relé de seguridad si el ESP32 deja de pulsar un pin). Barato, entra si el layout lo permite. Jorge no lo descartó: lo que no se quiere es encarecer la placa con elementos costosos.
- **Alimentación y EMI** (placa nueva) — fuente con filtro EMI y buen rechazo de línea (Mean Well IRM-10-5/20-5 o HLK-PM01 original). Varistor y fusible en la entrada. Después de la fuente: 470–1000 µF, ferrita, 10 µF + 100 nF y TVS en 5 V. Varistor en la bobina del contactor. Segunda fuente solo para JD-VCC de los módulos relé.
- **Termocupla** — par trenzado blindado, malla a tierra en un solo extremo, a 20 cm o más de potencia y bobina, cruce a 90°, 10 nF entre T+ y T−, ferrita en cada conductor.
- **Persistir la curva del firmware entre reinicios** — `bufferCurva[1500]` está en RAM y se pierde con cada cuelgue o corte.
- **`temp_inicio` redundante** — guardarlo también en EEPROM con CRC. Hoy vive solo en NVS `estado` y un arranque fresco lo pisa.
- **Exportar informe** — decidir si el informe debe descartar los puntos desplazados por `rebasarCurva`.
- **ESP-NOW "P" duplicado** — en un esclavo en marcha reinicia el proceso. Detectado en la revisión de 3.6.7, sin corregir.

### Técnico

- **Teórica al reabrir — rama sin datos** — en `calcularYGuardarCurva`, el `else` (resync sin puntos) solo usa `curvaMeta.tempInicio`; si no hay curvaMeta hace `return` sin mirar `tempMismaHorneada`. Reabrir tras un corte con resync fallido y sin curvaMeta deja la pantalla sin teórica.
- **Teórica al reabrir — espera de 1 s** — con firmware que no publica `curvaMeta`, toda reapertura en frío demora la teórica 1 s antes del resync y 1 s después (2 s en total). Se puede saltear la espera cuando `tempMismaHorneada` ya tiene valor.
- **Teórica al reabrir — `tempInicio` malo ya guardado** — si una reapertura previa al fix del 2026-10-05 guardó en `INICIO` la temperatura de reanudación, `tempInicioPreviaRef` la toma como buena hasta que llegue `curvaMeta` o arranque otra horneada.
- **Teórica al reabrir — `mismaHorneada` inalcanzable** — por el `clearCurvaTeorica()` previo, esa rama y `huboRebase` nunca se cumplen. Código muerto en la práctica; decidir si se elimina o si se captura también `tIniciosMap` antes del clear.
- **Horneada nueva (`esNuevo && !keepHistorial`)** — con punto real de `resincronizarCurvaReal`, `tempAncla` es el primer punto; sin punto real ya usa `curvaMeta.tempInicio` (espera hasta 1 s) y solo cae a `tempCapture` si no llega.
- **Verificación pendiente** — los commits `bad6f4c` y `f3d53a2` se hicieron sin `npm run build` (prompts NO COMPILAR). Falta build y prueba en horno real.
- **Bundle size** — Recharts + MQTT.js son las causas principales. Solución: dynamic import de Recharts (`React.lazy`) para code-split. No es bloqueante pero afecta TTI en conexiones lentas.
- **Deploy** — actualmente manual (`git push` → GitHub Actions). El workflow ya está en `.github/workflows/deploy.yml`. URL: `https://jorgecflores-oss.github.io/ceramientas-web/`.

## Arquitectura Web Push (implementado 2026-07-15)

### Flujo

```
Firmware ESP32
    └── MQTT topic ceramientas/{id}/notif
            └── Cloudflare Durable Object (WebSocket MQTT persistente)
                    └── Web Push API → Service Worker → notificación OS
```

### push-worker/ (Cloudflare Worker)

Ruta: `C:\Users\Jorge\ceramientas-web\push-worker\`

- `src/index.ts` — HTTP handler: `GET /vapid-public-key`, `POST /subscribe`, `DELETE /subscribe`
- `src/bridge.ts` — `MqttPushBridge` Durable Object: mantiene WebSocket MQTT persistente, detecta `/notif`, dispara push a todos los suscriptores del hornoId
- `src/push.ts` — implementación nativa RFC 8291 + RFC 8188 (VAPID JWT + cifrado aes128gcm) sin dependencias npm

**KV namespace**: `SUBS` — keys: `sub:{hornoId}:{endpoint[-32:]}`, TTL 90 días, se renueva al reabrir la app.

**Secrets requeridos** (cargar con `wrangler secret put`):
- `VAPID_PRIVATE_KEY` → `Ge9Vd8P8diA0u_ICZCTPH86kcqC5Vl5--cnuKkQyayg`
- `VAPID_PUBLIC_KEY` → `BGUC52Lo3tmFLwjQYhTRVSBOuF6YS6JqXCLtpZo_EOxYMlrtrX-pPZutglY_VAly6pg3sOmdVhZ_1BHVnMjQn4k`
- `VAPID_SUBJECT` → `mailto:floresdiener@gmail.com`
- `MQTT_USER` → `ceramientas`
- `MQTT_PASS` → `8264Tomy`

### Deploy Worker (estado al 2026-07-15)

KV namespace `SUBS` ya creado (id `59bdf61299cf4e0ca5bd9f1603b583c2`). Secrets ya cargados en Cloudflare. Falta activar plan Workers Paid ($5/mes) para poder deployar (Durable Objects requieren plan pago).

```powershell
# Cuando se active el plan Paid, desde push-worker/:
wrangler deploy
# → copiar la URL a PUSH_WORKER_URL en src/utils/constants.ts
```

### push-server/ (alternativa Node.js para Fly.io o VPS)

Ruta: `C:\Users\Jorge\ceramientas-web\push-server\`

Alternativa al Cloudflare Worker, sin Durable Objects. Requiere proceso persistente (Fly.io con crédito gratuito, VPS, etc.).

- `server.js` — Express + mqtt.js + web-push. Suscripciones en memoria (se re-registran al abrir la app vía `refreshPushSubscription`). Conecta a HiveMQ via `mqtts://` port 8883. Escucha `ceramientas/+/notif` y dispara push.
- `Dockerfile` — node:20-alpine
- `fly.toml` — región `gru` (São Paulo), `auto_stop_machines = false`, `min_machines_running = 1`

Deploy: `fly launch` + `fly secret set VAPID_* MQTT_*` + `fly deploy` desde `push-server/`.

### Webapp

- `src/sw.ts` — Service Worker personalizado (injectManifest): precaching + handler `push` + handler `notificationclick`
- `src/services/pushService.ts` — `requestPushPermission`, `suscribirPush`, `desuscribirPush`, `pushSuscripto`, `refreshPushSubscription` (re-registra en servidor al abrir la app, maneja reinicios)
- `src/pages/HornoPage.tsx` — modal ntfy automático al montar (primera vez por hornoId); sin botón campana. Cuando se active `PUSH_WORKER_URL`, agregar botón y lógica Web Push.
- `src/utils/constants.ts` — `VAPID_PUBLIC_KEY` (hardcodeada) + `PUSH_WORKER_URL` (vacío = modo ntfy.sh activo)
- `vite.config.ts` — cambiado de `generateSW` a `injectManifest` para soportar SW personalizado

### UX notificaciones (HornoPage)

**Actual (ntfy.sh, sin servidor):**
- Al montar HornoPage, si no existe `@ceramientas_ntfy_shown_{hornoId}` en localStorage → muestra modal automáticamente.
- Modal tiene 3 pasos: descargar app ntfy (gratis, sin cuenta) → copiar nombre del horno → abrir ntfy, tap "+", pegar nombre, suscribirse.
- Al cerrar con "Listo, lo configuro después" → graba la flag, no vuelve a aparecer para ese hornoId.
- Si el usuario vincula un horno nuevo, aparece de nuevo para ese nuevo hornoId.

**Futuro (Web Push nativo, cuando `PUSH_WORKER_URL !== ''`):**
- Agregar botón campana en header + lógica `togglePush` (requestPermission → pushManager.subscribe → POST al servidor).
- `pushActivo` refleja el estado real de la suscripción.

### Notificaciones actuales: ntfy.sh (gratis, sin servidor)

El firmware hace HTTP POST a `https://ntfy.sh/ceramientas-{HORNO_ID}` en paralelo a cada publish MQTT de `/notif`.
No requiere cuenta ni servidor. Límite free tier: 250 mensajes/día por topic (más que suficiente para cualquier horneada).

**Eventos notificados por el firmware** (no hay notificación de inicio — el usuario lo arrancó, ya lo sabe):
- `etapa` — cambio de etapa (rampa siguiente)
- `meseta` — meseta alcanzada
- `fin` — horneada finalizada
- `corte_luz` — corte de luz detectado, suministro reestablecido
- `rampa_lenta` — temperatura sube más despacio de lo programado
- `rampa_rapida` — temperatura sube más rápido de lo programado (alarma)
- `alarma_critica` — temperatura máxima superada
- `alarma_exceso` — exceso de temperatura final

Para recibir notificaciones: instalar app ntfy en el celular (gratis, sin cuenta) → suscribirse al topic `ceramientas-{hornoId}`. Las notificaciones llegan aunque la app ntfy esté cerrada y la pantalla apagada.

### Escalabilidad

Cloudflare Workers Free: 100K req/día gratis. Web Push API: gratuita en Apple/Google/Mozilla sin límite de usuarios.
HiveMQ Free: 100 conexiones concurrentes → al llegar a ~80 hornos vendidos, migrar a VPS propio (~$6/mes, Mosquitto + Node.js).

### Migración futura: push nativo integrado en la webapp

Cuando se quiera eliminar la dependencia de ntfy.sh y tener push integrado:
1. Deployar `push-server/` (Node.js) en Fly.io o similar, O activar `push-worker/` en Cloudflare Workers Paid
2. Completar `PUSH_WORKER_URL` en `src/utils/constants.ts`
3. Agregar botón campana en HornoPage con lógica Web Push (ver sección "UX notificaciones")

## Repo

`jorgecflores-oss/ceramientas-web` (main branch).
