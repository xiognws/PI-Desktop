import type { ChangelogEntry } from "./changelog.js";

export const esEntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "Un turno que se reparte entre varios subagentes ya no congela la ventana. Las ejecuciones de herramientas y las lecturas que el escritorio necesita — abrir una sesión, añadir un mensaje, cambiar un ajuste — compartían un presupuesto de 32 peticiones, así que un camino de herramientas ocupado podía rechazarlas todas y los mensajes dejaban de llegar a la base de datos. Ahora tienen presupuestos separados.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "El modo inteligente vuelve a supervisar cada turno: la mitad fuerte abre el turno, decide cuánto trabajo es, lo reparte en paquetes con `Task` al trabajador y juzga cada informe antes del siguiente paquete. Entregar el turno entero a la mitad barata era lo predeterminado —sin plan ni veredicto—; ahora es opcional.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Cada respuesta terminada lleva ahora una etiqueta breve que dice qué mitad del par inteligente la respondió — principal o sub — y aparece al terminar el turno, sin reabrir la conversación. La fila de una delegación muestra el modelo de su delegado.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "La mitad fuerte del modo inteligente ahora delega en lugar de hacer el trabajo: el modelo trabajador del par se registra como destino de delegación aunque no esté en tu lista de subagentes, así que un turno orquestador entrega los pasos mecánicos a la mitad barata y lee el informe. Cada respuesta muestra además el modelo que la produjo.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Cada estado de la sesión aparece ahora junto a su título: una ejecución en espera de tu aprobación del plan, mensajes en cola tras el turno actual y un turno interrumpido tienen su propia marca. Un turno detenido ya no parece un fallo, y un turno terminado en otra ventana deja de girar aquí.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "Los recuentos de cambios de git bajo el cuadro de entrada ahora pertenecen al proyecto y no a una sola conversación: todas las sesiones del mismo checkout muestran una única cifra compartida, y al cambiar de sesión aparecen de inmediato los últimos valores conocidos en lugar de vaciarse la fila mientras git vuelve a leer.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "El modo inteligente ahora usa el par configurado en Ajustes y no una copia congelada en la conversación: una sesión que aún apunta a un modelo principal o secundario anterior adopta el par configurado en su siguiente turno y lo conserva.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "WorkBuddy ya no falla con un error de transporte al arrancar: la puerta de enlace conserva su puerto local, una lista de modelos lenta se vuelve a leer en lugar de reiniciar el proceso, y un turno espera a la puerta de enlace antes de llamarla.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "Los cambios de un turno ahora se leen como una fila por archivo que se abre en un diff numerado en el lugar, con los tramos sin cambios plegados y contados, en vez de un panel de proceso aparte.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Ejecuta una conversación con un par de modelos (modo inteligente): los turnos simples arrancan con el modelo barato y el fuerte supervisa y orquesta cuando el turno se pone serio.",
      "La memoria ahora reemplaza una entrada obsoleta en vez de dejar convivir dos versiones del mismo hecho.",
      "Los cambios de código se leen de un vistazo: el visor de archivos aplica gramáticas a los lenguajes comunes, los diff se dibujan como diff y el markdown se abre ya renderizado.",
      "El uso es visible: cada solicitud se cronometra, el trabajo delegado cuenta en el total de la sesión y el gasto se resume por proveedor y modelo.",
      "Las sesiones largas siguen sanas: la compactación se dimensiona al tamaño de ventana del modelo, las respuestas truncadas se reintentan y la sesión retoma desde el checkpoint donde compactó.",
      "La revisión del sidecar ya no reporta falsas fallas de flujo cortado, AutoTest se convierte en una superficie de ventana de primera clase y el empaquetado rechaza un kernel binario más viejo que el código.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Proyectos, sesiones, complementos, modelos y tareas programadas conviven en una sola aplicación de escritorio.",
      "Elige el modo agente, plan o meta en cada sesión; cada llamada a herramienta pasa primero por la capa de permisos.",
      "Delega trabajo a cinco subagentes integrados (explorador, revisor de código, ejecutor de pruebas, corrector y diseñador de UI), cada uno con su propio contexto.",
      "Conecta cualquier endpoint compatible con OpenAI o un entorno local de modelos y cambia de modelo con la sesión en marcha.",
      "Amplía el propio escritorio con complementos: comandos, paneles, widgets flotantes, vistas del panel de trabajo, herramientas de agente, temas, servidores MCP y servicios en segundo plano.",
      "Los datos se quedan en este equipo: sesiones, registros y credenciales son locales y la aplicación no envía telemetría.",
      "Revisa cambios en el panel de diff, sigue los comandos en segundo plano y reabre cualquier archivo tocado desde la lista de artefactos.",
      "Ejecuta tareas programadas de agente con la aplicación abierta y muestra tarjetas interactivas dentro de la conversación.",
    ],
  },
];
