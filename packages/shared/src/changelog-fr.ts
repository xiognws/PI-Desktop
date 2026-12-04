import type { ChangelogEntry } from "./changelog.js";

export const frEntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "Un tour qui se répartit entre plusieurs sous-agents ne fige plus la fenêtre. Les exécutions d'outils et les lectures dont le bureau a besoin — ouvrir une session, ajouter un message, changer un réglage — partageaient un budget de 32 requêtes : un chemin d'outils occupé pouvait toutes les refuser et les messages n'atteignaient plus la base. Ils ont désormais des budgets séparés.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "Le mode intelligent supervise à nouveau chaque tour : la moitié forte ouvre le tour, décide de la charge de travail, la répartit en paquets via `Task` vers l'ouvrier et juge chaque rapport avant le paquet suivant. Confier tout le tour à la moitié économique était la valeur par défaut — sans cadrage ni verdict ; c'est désormais une option.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Chaque réponse terminée porte désormais une courte étiquette indiquant quelle moitié de la paire intelligente a répondu — principale ou secondaire — affichée dès la fin du tour, sans rouvrir la conversation. Une ligne de délégation montre le modèle de son délégué.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "La moitié forte du mode intelligent délègue désormais au lieu de faire le travail : le modèle ouvrier de la paire est enregistré comme cible de délégation même s'il n'est pas dans ta liste de sous-agents, donc un tour d'orchestration confie les étapes mécaniques à la moitié économique et lit le rapport. Chaque réponse indique aussi le modèle qui l'a réellement produite.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Chaque état de session s'affiche désormais devant son titre : une exécution en attente de votre approbation du plan, des messages en file derrière le tour en cours et un tour interrompu ont chacun leur marque. Un tour arrêté n'apparaît plus comme un échec, et un tour terminé dans une autre fenêtre cesse de tourner ici.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "Les compteurs de modifications git sous le champ de saisie appartiennent désormais au projet et non à une seule conversation : toutes les sessions d'un même checkout affichent un chiffre partagé, et changer de session montre aussitôt les derniers totaux connus au lieu de vider la ligne pendant que git relit.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "Le mode intelligent utilise désormais la paire définie dans les réglages, et non une copie figée dans la conversation : une session qui désigne encore un ancien modèle principal ou secondaire adopte la paire configurée au tour suivant et la conserve.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "WorkBuddy n'échoue plus avec une erreur de transport au démarrage : la passerelle garde son port local, une liste de modèles lente est relue au lieu de redémarrer le processus, et un tour attend la passerelle avant de l'appeler.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "Les modifications d'un tour s'affichent désormais une ligne par fichier, qui s'ouvre sur un diff numéroté sur place ; les passages inchangés sont repliés et comptés, au lieu d'un panneau de processus séparé.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Menez une conversation avec une paire de modèles (mode intelligent) : les tours simples démarrent sur le modèle économique, le modèle fort supervise et orchestre quand le tour devient sérieux.",
      "La mémoire remplace désormais une entrée obsolète au lieu de laisser coexister deux versions du même fait.",
      "Les changements de code se lisent d’un coup d’œil : le visionneuse de fichiers colore les langages courants avec des grammaires, les diff s’affichent en diff et le markdown s’ouvre pré-rendu.",
      "L’usage est visible : chaque requête est chronométrée, le travail délégué compte dans le total de session, et la dépense est résumée par fournisseur et par modèle.",
      "Les longues sessions restent saines : la compaction est calibrée sur la fenêtre du modèle, les réponses tronquées sont réessayées, et la session reprend depuis le checkpoint où elle a compacté.",
      "La revue sidecar ne signale plus de faux flux coupés, AutoTest devient une surface de fenêtre à part entière, et l’empaquetage refuse un binaire kernel plus ancien que les sources.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Projets, sessions, extensions, modèles et tâches planifiées vivent dans une seule application de bureau.",
      "Choisissez le mode agent, plan ou objectif par session ; chaque appel d'outil passe d'abord par la couche de permissions.",
      "Déléguez le travail à cinq sous-agents intégrés (explorateur, relecteur de code, exécuteur de tests, correcteur et designer d'interface), chacun avec son propre contexte.",
      "Connectez n'importe quel point d'accès compatible OpenAI ou un moteur de modèles local, et changez de modèle dans une session en cours.",
      "Étendez le bureau lui-même avec des extensions : commandes, panneaux, widgets flottants, vues du panneau de travail, outils d'agent, thèmes, serveurs MCP et services d'arrière-plan.",
      "Les données restent sur cette machine : sessions, journaux et identifiants restent locaux, et l'application n'envoie aucune télémétrie.",
      "Relisez les modifications dans le panneau de diff, suivez les commandes d'arrière-plan et rouvrez les fichiers touchés depuis la liste des artefacts.",
      "Exécutez des tâches d'agent planifiées pendant que l'application est ouverte et affichez des cartes interactives dans la conversation.",
    ],
  },
];
