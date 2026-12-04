import type { ChangelogEntry } from "./changelog.js";

export const deEntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "Ein Zug, der an mehrere Sub-Agenten ausfällt, friert das Fenster nicht mehr ein. Werkzeugläufe und die Lesezugriffe, die der Desktop zum Arbeiten braucht — Sitzung öffnen, Nachricht anhängen, Einstellung ändern — teilten sich ein Budget von 32 Anfragen, sodass ein beschäftigter Werkzeugpfad sie alle abweisen konnte und Nachrichten die Datenbank nicht mehr erreichten. Beide haben jetzt eigene Budgets.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "Der Smart-Modus beaufsichtigt wieder jeden Zug: Die starke Hälfte eröffnet den Zug, entscheidet, wie viel Arbeit die Anfrage ist, delegiert sie paketweise per `Task` an den Worker und prüft jeden Bericht, bevor das nächste Paket startet. Einen ganzen Zug an die günstige Hälfte zu geben war zuvor die Voreinstellung — ohne Planung und ohne Prüfung; das ist jetzt optional.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Jede abgeschlossene Antwort trägt jetzt eine kurze Marke, welche Hälfte des Smart-Paars sie beantwortet hat — Haupt oder Sub — und die Marke erscheint am Zugende, ohne die Unterhaltung neu zu öffnen. Eine Delegationszeile zeigt das Modell ihres Delegierten.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "Der starke Teil des Smart-Modus delegiert jetzt, statt die Arbeit selbst zu machen: das Worker-Modell des Paars wird als Delegationsziel eingetragen, auch wenn es nicht in deiner Subagenten-Liste steht, sodass ein orchestrierender Zug seine mechanischen Schritte an die günstige Hälfte übergibt und den Bericht liest. Jede Antwort zeigt außerdem das Modell, das sie tatsächlich erzeugt hat.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Jeder Sitzungszustand erscheint jetzt vor dem Titel: eine auf deine Planfreigabe wartende Ausführung, hinter dem laufenden Zug wartende Eingaben und ein abgebrochener Zug haben je eine eigene Marke. Ein selbst gestoppter Zug gilt nicht mehr als Fehler, und ein in einem anderen Fenster beendeter Zug dreht hier nicht weiter.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "Die Git-Änderungszahlen unter dem Eingabefeld gehören jetzt zum Projekt statt zu einem einzelnen Gespräch: alle Sitzungen desselben Checkouts zeigen dieselbe Zahl, und beim Sitzungswechsel erscheinen sofort die zuletzt bekannten Werte, statt dass die Zeile während des erneuten Einlesens leer bleibt.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "Der Smart-Modus nutzt jetzt das in den Einstellungen gewählte Modellpaar statt einer in die Unterhaltung eingefrorenen Kopie: Eine Sitzung mit älterem Haupt- oder Nebenmodell übernimmt beim nächsten Zug das konfigurierte Paar und behält es.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "WorkBuddy scheitert beim Start nicht mehr an einem Transportfehler: Das Gateway behält seinen Loopback-Port, eine langsame Modellliste wird erneut gelesen statt den Prozess neu zu starten, und ein Turn wartet auf das Gateway, bevor er es anspricht.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "Änderungen einer Runde stehen jetzt als eine Zeile pro Datei bereit, die sich zu einem nummerierten Diff an Ort und Stelle öffnet; unveränderte Abschnitte werden gefaltet und gezählt, statt in einem eigenen Prozess-Panel zu landen.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Führe eine Unterhaltung mit einem Modellpaar (Smart-Modus): einfache Runden starten auf dem günstigen Modell, das starke Modell überwacht und orchestriert, wenn es ernst wird.",
      "Das Gedächtnis ersetzt einen veralteten Eintrag, statt zwei Versionen derselben Tatsache nebeneinander bestehen zu lassen.",
      "Code-Änderungen auf einen Blick: der Dateianzeiger färbt gängige Sprachen mit Grammatik, Diff-Blöcke erscheinen als Diff und Markdown öffnet gerendert.",
      "Verbrauch ist sichtbar: jeder Request wird getaktet, delegierte Arbeit zählt in die Sitzungssumme, die Ausgabe wird nach Anbieter und Modell zusammengefasst.",
      "Lange Sitzungen bleiben gesund: die Kompaktion ist an das Modell-Fenster dimensioniert, abgeschnittene Antworten werden erneut angefordert und die Sitzung fährt am Kontrollpunkt fort.",
      "Die Sidecar-Prüfung meldet keine falschen Strom-Schnitt-Fehler mehr, AutoTest wird zu einer echten Fensteroberfläche und das Packaging verweigert ein älteres Kernel-Binary.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Projekte, Sitzungen, Plugins, Modelle und geplante Aufgaben liegen in einer Desktop-App statt in getrennten Werkzeugen.",
      "Wähle pro Sitzung Agent-, Plan- oder Zielmodus; jede Werkzeugausführung entscheidet zuerst die Berechtigungsschicht.",
      "Delegiere Arbeit an fünf eingebaute Subagenten (Explorer, Code-Reviewer, Testläufer, Fixer und UI-Designer), jeweils mit eigenem Kontext.",
      "Verbinde beliebige OpenAI-kompatible Endpunkte oder eine lokale Modell-Laufzeit und wechsle das Modell in einer laufenden Sitzung.",
      "Erweitere den Desktop selbst mit Plugins: Befehle, Panels, schwebende Widgets, Arbeitsbereichsansichten, Agent-Werkzeuge, Themes, MCP-Server und Hintergrunddienste.",
      "Daten bleiben auf diesem Rechner: Sitzungen, Protokolle und Zugangsdaten liegen lokal, die App sendet keine Telemetrie.",
      "Prüfe Änderungen im Diff-Panel, verfolge Hintergrundbefehle und öffne jede berührte Datei über die Artefaktliste erneut.",
      "Führe geplante Agent-Aufgaben aus, während die App läuft, und rendere interaktive Karten direkt im Gespräch.",
    ],
  },
];
