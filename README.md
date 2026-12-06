# NexoDescargas

Gestor de descargas de escritorio para Windows, pensado para enlaces públicos de:

- Marketcat Drive
- RapidShare.co
- LolaUp
- Solred
- UsersDrive
- MegaUp
- PixelDrain
- Fireload
- Rootz
- MediaFire
- GoFile (carpetas públicas y archivos)

Incluye cola persistente y reordenable, descargas simultáneas, pausa y reanudación mediante HTTP Range, reintentos automáticos, medición suavizada de velocidad, tiempos estimados, límite de velocidad, búsqueda, detección de duplicados, extracción de enlaces reales desde wrappers tipo `ouo.io?s=...` y un instalador NSIS.

Al pegar una carpeta pública de GoFile, se añaden sus archivos y subcarpetas a la cola con nombre y tamaño, en el orden publicado por el sitio. La sesión de invitado se gestiona mediante la web de GoFile en un navegador interno sin acceso a Node.js. Se reutilizan el navegador y el listado durante 15 minutos; las partes se resuelven desde la carpeta, sin abrir una página ni consultar la API por cada archivo. Los enlaces se renuevan al caducar la caché o si el servidor los rechaza.

Si GoFile limita las consultas (HTTP 429 o `error-rateLimit`), toda su cola espera al menos dos minutos; las esperas aumentan si persiste el límite. Los fallos al cargar componentes de la web esperan un minuto antes de reintentar. Los demás hosts pueden continuar. `error-notPremium` muestra un mensaje de acceso y detiene nuevas consultas a GoFile hasta un reintento explícito: el programa no puede conceder Premium ni eludir las restricciones del sitio. Las descargas parciales y las partes en espera se conservan.

Al cerrar la ventana, NexoDescargas permanece en la bandeja del sistema para que las transferencias continúen. La opción **Salir completamente** está disponible en el menú del icono de la bandeja.

La cola, las preferencias y el progreso se guardan en disco. Tras un cierre inesperado o apagón, la aplicación verifica el tamaño real de los archivos parciales y reanuda las descargas pendientes.

Los cortes temporales de Electron (como `ERR_CONNECTION_RESET`, cambios de red o desconexiones) se reintentan a los 5 segundos, aumentando la espera hasta un máximo de 60 segundos si persisten. Antes de reintentar se cierra el archivo parcial y se comprueba su tamaño real; se renueva el enlace y se solicita el tramo restante mediante HTTP Range. Al abrir la aplicación con inicio automático activado también se recuperan los errores de red guardados por versiones anteriores. Las descargas pausadas y los errores permanentes conservan su estado.

Durante una espera breve de reintento, una descarga parcial reserva su cupo para reanudarse antes de iniciar el siguiente archivo. Pausarla o quitarla libera ese cupo; las esperas compartidas de GoFile siguen permitiendo otros hosts. La cuenta regresiva se actualiza cada segundo y el mensaje de error anterior se limpia al volver a la cola.

Cuando un servidor admite HTTP Range, la reanudación continúa directamente desde el byte guardado. Si un servidor ignora Range (como ocurre actualmente con Marketcat), NexoDescargas conserva el archivo parcial, vuelve a leer por red el tramo previo sin escribirlo de nuevo y continúa anexando desde el punto correcto. La interfaz muestra **Recuperando punto de reanudación…** durante ese proceso.

En Windows, las preferencias se almacenan en `%APPDATA%\nexo-descargas\config.json`, con una copia de seguridad `config.json.bak`. El estado de la cola se conserva por separado en `state.json`.

## Registros de diagnóstico

Desde **Preferencias → Abrir carpeta de registros** o el menú del icono de la bandeja, se abre `%APPDATA%\nexo-descargas\logs`.

El archivo `nexo.log` conserva los inicios y cierres, errores de la interfaz y del proceso principal, consultas fallidas, pausas, respuestas HTTP, puntos de reanudación y reintentos. Durante una transferencia registra el avance aproximadamente cada 30 segundos. Cada línea es un evento JSON con fecha UTC y un identificador de sesión; cada descarga se identifica por su ID y nombre.

El historial se mantiene al reiniciar y rota automáticamente: hasta 5 MB por archivo, con tres archivos anteriores (`nexo.log.1` a `nexo.log.3`), unos 20 MB en total. Los tokens, contraseñas, cookies, cabeceras y rutas completas de enlaces se ocultan. Los nombres de archivo y datos técnicos sí aparecen. Los registros son locales y no se envían automáticamente. Para revisar un fallo, comparte `nexo.log` y las copias anteriores disponibles. Los errores ocurridos antes de instalar esta versión no pueden reconstruirse; se registra el estado que siga guardado en la cola.

## Desarrollo

Requiere Node.js 20 o superior.

```powershell
npm install
npm run dev
```

## Compilar e instalar

```powershell
npm test
npm run dist
```

El instalador se genera en `release/`.

## Alcance

NexoDescargas trabaja con enlaces que el usuario ya puede descargar públicamente. No evade CAPTCHA, contraseñas, pagos ni límites impuestos por los sitios. Cuando un host exige una verificación humana para crear el enlace directo, la aplicación conserva nombre/tamaño si la página los publica y muestra un error claro en vez de quedarse esperando. Los adaptadores pueden necesitar ajustes si un proveedor cambia su página o API.

## Licencia

MIT
