# Double Take

[English](./README.md) | [Russian](./README.ru.md) | [Simplified Chinese](./README.zh-CN.md) | [Spanish](./README.es.md)

El archivo `README.md` en inglés es la versión canónica; este archivo es su traducción.

Un observador silencioso de segunda opinión, **solo para personas**, para [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Un modelo revisor independiente lee cada turno raíz completado y muestra una tarjeta de nota descartable sobre el cuadro de entrada cuando es probable que la persona haya pasado por alto algo importante; nada entra en el contexto del agente.

La intención refleja *You Should Know* de Claude Code. Versión `0.9.1`, MIT. Los contratos profundos están en [docs/reference.md](./docs/reference.md).

## Qué hace

Cuando un turno raíz completado cumple los requisitos, el host inicia como máximo un trabajo de revisión sin herramientas. Ese trabajo puede realizar más de una llamada al modelo si una solicitud se reintenta o se reanuda tras una pausa por cuota. El revisor permanece callado salvo que encuentre algo relevante.

Se ejecuta en uno de cinco modos: `Relaxed` (solo lo crítico), `Balanced` (predeterminado), `Strict`, `Paranoid` o `Custom` (usa un prompt personalizado). Consulta [compuertas](./docs/reference.md#gates), [modos y prompts](./docs/reference.md#modes-and-prompts) y el [contrato de veredicto](./docs/reference.md#verdict-contract).

## El invariante solo para personas

El plugin no puede hablar con el agente: nada de steer, inject, follow-up, inbox, wake-up ni escritura en el registro de sesión, y ningún cambio en el contexto del modelo principal.

Las notas viven en la memoria del host. Solo el navegador lee las notas y las métricas locales a través de rutas autenticadas `/api/dsh-double-take/*`, incluida la ruta de solo lectura `GET`/`HEAD /api/dsh-double-take/metrics` ([métricas locales](./docs/reference.md#local-metrics), [rutas de estado y autocomprobación](./docs/reference.md#status-and-self-check-routes)). Una prueba a nivel de código fuente (`test/invariant.test.js`) protege esta frontera.

## Instalación desde GitHub

Las mitades de host y de navegador son archivos `lib/*.js` consignados en el repositorio, compilados desde `src/`, así que la instalación no necesita ninguna compilación de fuentes ni ejecuta ningún hook `prepare` o `install`. Instala una ref de versión inmutable:

```sh
dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.9.1
```

La ref fijada conserva la atribución de la instalación; introduce la misma dirección en el diálogo **Add plugin** de Desktop. El paquete deja la ruta en automático: el plugin descubre una ruta de DeepSeek y un modelo de chat estable en el primer turno que cumpla los requisitos, o permanece callado si no hay ruta.

Reinicia el host o deja que HMR recargue el perfil. Para pasar a una versión posterior, instala su etiqueta; para reinstalar la misma versión, elimina el plugin primero. Detalles: [atribución de la instalación y descubrimiento de rutas](./docs/reference.md#install-attribution-and-route-discovery).

### Configuración

Coloca una fila para Double Take en `$DSH_HOME/profiles/<profile>/cordis.patch.yml`.

Tanto `provider` como `model` usan por defecto el descubrimiento **automático** de DeepSeek. Configurar ambos fija la pareja exacta; configurar uno fija esa mitad; configurar cualquiera como cadena vacía desactiva al revisor.

Un parche reemplaza toda la configuración de la fila, así que repite cada clave que quieras conservar.

```yaml
- id: double-take
  name: dsh-double-take
  config:
    provider: deepseek-official
    model: deepseek-flash
    minDeltaChars: 1200
    cooldownTurns: 5
    maxReviewerCallsPerHour: 8
```

Solo funciona una ruta disponible en el perfil; declarar un modelo no lo hace disponible. La tarjeta de ajustes cubre los demás campos. Esquema completo: [campos de configuración del revisor](./docs/reference.md#reviewer-config-fields).

### Actualizar desde You Should Know (migración manual)

> **Advertencia:** elimina el paquete anterior antes de instalar el nuevo. El nuevo `OWNER_KEY` no reconoce al plugin anterior, así que ambos revisores pueden ejecutarse a la vez.

1. Elimina el paquete anterior:

   ```sh
   dsh plugin --profile <profile> remove dsh-you-should-know
   ```

2. En `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, edita la fila existente `you-should-know`.
   Cambia `id: you-should-know` -> `id: double-take` y `name: dsh-you-should-know` -> `name: dsh-double-take`.

   Conserva todo el bloque `config`, incluidos `topicMemory` y los metadatos de actualización, en esa misma fila.
   No añadas una fila nueva.

   La fila migrada debe llevar tanto `id: double-take` como `name: dsh-double-take`, aunque la fila anterior omitiera `name`.

3. Instala el paquete nuevo con el comando add fijado que aparece en **Instalación desde GitHub** arriba.
4. Reinicia el host de DSH o recarga el perfil, luego recarga la página del navegador.

Si el paso 2 ocurre antes de reiniciar, la misma configuración se lee bajo el nuevo id de fila, así que los valores guardados y la memoria de temas sobreviven. No hay migración automática, ni herramienta de migración, ni vuelta atrás al id de fila anterior; instalar encima del paquete anterior no es una migración.

## Uso de Double Take

La tarjeta de nota aparece sobre el cuadro de entrada. **Add to chat** escribe un borrador y nunca lo envía. **Dismiss**, **Knew it**, **Thanks** y **Explain** resuelven o explican una nota; **History** enumera las notas guardadas. **Critical only** oculta las notas no críticas.

La tarjeta de ajustes incluye **Local metrics** y diagnósticos; el encabezado de sesión muestra la ruta efectiva, el número de pendientes y las sobrescrituras de modelo y modo solo para la sesión, con **resume** tras una pausa por cuota. Sin notas ni historial, el espacio queda vacío. El plugin busca actualizaciones pero nunca las instala. Detalles: [detalles de la interfaz web](./docs/reference.md#web-ui-details), [cadencia adaptativa](./docs/reference.md#adaptive-cadence), [comprobador de actualizaciones](./docs/reference.md#update-checker).

## Métricas locales y privacidad

Double Take guarda métricas locales siempre activas en el campo `localMetrics` de este plugin, en la fila de ajustes de este perfil en este dispositivo; no abarcan todo el dispositivo. Acumulan recuentos de revisiones, Explain, notas y reacciones, categorías de tokens y tiempo de flujo del proveedor.
`localMetrics` y `topicMemory` son los campos duraderos; las notas, descartes, resultados de Explain y el historial se reinician con la sesión.
`topicMemory` guarda tokens normalizados reconstruidos a partir de las notas que confirmaste con **Knew it**. Esos tokens pueden revelar el cuerpo de la nota confirmada: unirlos puede reproducir el cuerpo normalizado y, cuando una nota corta o un texto CJK se normaliza en un solo token, ese token por sí solo es todo el cuerpo normalizado.
`localMetrics` no guarda texto de notas, rutas de origen, fragmentos, prompts ni conversaciones, y nada se envía como telemetría. La interfaz no hace afirmaciones de tokens ahorrados, tiempo ahorrado ni dinero; las descargas de npm y los contadores de GitHub no son instalaciones.

El revisor recibe solo el fragmento acotado y la cápsula de evidencia: sin prompt de sistema, instrucciones del proyecto, definiciones de herramientas ni adjuntos. Las notas nunca entran en la transcripción, y las rutas usan la sesión del navegador. Detalles: [métricas locales](./docs/reference.md#local-metrics), [limitaciones](./docs/reference.md#limitations).

## Limitaciones

- Las notas, descartes, resultados de Explain y el historial están en memoria; solo `topicMemory` y `localMetrics` sobreviven a un reinicio.
- El sondeo no es push: una nota puede tardar hasta un intervalo en aparecer.
- No hay CLI ni entrega headless.
- Una nota del revisor es salida de un modelo, no un hecho verificado.
- La cookie de sesión es la frontera de acceso; mantén el servidor en loopback.
- La interfaz y el texto público son solo en inglés; la documentación está traducida.

Lista completa: [limitaciones](./docs/reference.md#limitations).

## Desarrollo

`src/*.ts` es la fuente de verdad en TypeScript `7.0.2`, y `lib/*.js` es su salida consignada. Ejecuta `npm run build` después de cualquier edición de fuentes; una instalación envía los archivos consignados y nunca los compila.

```sh
npm run check
npm test
npm run smoke:local
```

La suite se describe en [cobertura de pruebas](./docs/reference.md#test-coverage); la mecánica de las compuertas está en [desarrollo y compuertas](./docs/reference.md#development-and-gates).

## Documentación

Los contratos profundos, las rutas y las partes internas están en [docs/reference.md](./docs/reference.md), incluidas [métricas locales](./docs/reference.md#local-metrics) y [rutas de estado y autocomprobación](./docs/reference.md#status-and-self-check-routes). La línea base versionada de upstream está en [docs/upstream/README.md](./docs/upstream/README.md).

## Trabajo relacionado

[omdsh-dev/dsh-advisor](https://github.com/omdsh-dev/dsh-advisor) inyecta las notas de un segundo modelo en el agente principal, para que el agente pueda actuar sobre ellas. Double Take es solo para personas: sus notas nunca entran en la transcripción ni en el contexto del modelo.

## Licencia

MIT. Consulta [LICENSE](./LICENSE).

## Reglas del repositorio

La prosa orientada al repositorio sigue las [reglas del repositorio](./AGENTS.md) del proyecto, incluida la regla de solo inglés. El propietario permite los tres archivos README traducidos como la única prosa del repositorio que no está en inglés.
