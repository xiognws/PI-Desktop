import type { ChangelogEntry } from "./changelog.js";

export const ptBREntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "Um turno que se divide em vários subagentes não congela mais a janela. As execuções de ferramentas e as leituras de que o desktop precisa — abrir uma sessão, acrescentar uma mensagem, mudar uma configuração — dividiam um orçamento de 32 requisições, então um caminho de ferramentas ocupado podia recusar todas e as mensagens deixavam de chegar ao banco. Agora têm orçamentos separados.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "O modo inteligente volta a supervisionar cada turno: a metade forte abre o turno, decide quanto trabalho é, distribui em pacotes com `Task` para o trabalhador e julga cada relatório antes do próximo pacote. Entregar o turno inteiro à metade barata era o padrão — sem escopo nem veredito; agora é opcional.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Toda resposta concluída agora traz um rótulo curto dizendo qual metade do par inteligente respondeu — principal ou sub — exibido ao fim do turno, sem reabrir a conversa. A linha de uma delegação mostra o modelo do delegado.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "A metade forte do modo inteligente agora delega em vez de fazer o trabalho: o modelo trabalhador do par é registrado como destino de delegação mesmo que não esteja na sua lista de subagentes, então um turno orquestrador entrega as etapas mecânicas à metade barata e lê o relatório. Cada resposta também mostra o modelo que a produziu.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Todo estado da sessão agora aparece junto ao título: uma execução aguardando sua aprovação do plano, prompts na fila atrás do turno atual e um turno interrompido têm sua própria marca. Um turno parado não parece mais uma falha, e um turno concluído em outra janela para de girar aqui.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "As contagens de alterações do git sob a caixa de entrada agora pertencem ao projeto, e não a uma única conversa: todas as sessões do mesmo checkout mostram um único número compartilhado, e trocar de sessão exibe imediatamente os últimos valores conhecidos em vez de esvaziar a linha enquanto o git relê.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "O modo inteligente agora usa o par definido nas Configurações, e não uma cópia congelada na conversa: uma sessão que ainda aponta para um modelo principal ou secundário antigo adota o par configurado no próximo turno e o mantém.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "O WorkBuddy não falha mais com erro de transporte ao iniciar: o gateway mantém a porta local, uma lista de modelos lenta é relida em vez de reiniciar o processo, e um turno espera o gateway antes de chamá-lo.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "As mudanças de um turno agora aparecem como uma linha por arquivo que abre um diff numerado ali mesmo; trechos sem alteração ficam dobrados e contados, em vez de um painel de processo separado.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Rode uma conversa com um par de modelos (modo inteligente): turnos simples começam no modelo barato e o modelo forte supervisiona e orquestra quando o turno fica sério.",
      "A memória agora substitui uma entrada obsoleta em vez de deixar duas versões do mesmo fato conviverem.",
      "Mudanças de código se leem de relance: o visualizador de arquivos aplica gramáticas aos linguagens comuns, diffs são desenhados como diff e o markdown abre já renderizado.",
      "O uso fica visível: toda requisição é cronometrada, o trabalho delegado conta no total da sessão e o gasto é resumido por fornecedor e por modelo.",
      "Sessões longas permanecem saudáveis: a compactação é dimensionada à janela do modelo, respostas truncadas são refeitas e a sessão retoma do checkpoint onde compactou.",
      "A revisão do sidecar não mais reporta falhas falsas de fluxo cortado, o AutoTest vira uma superfície de janela de primeira classe e o empacotamento recusa um binário kernel mais antigo que as fontes.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Projetos, sessões, plugins, modelos e tarefas agendadas convivem em um único aplicativo de desktop.",
      "Escolha o modo agente, planejamento ou meta por sessão; cada chamada de ferramenta passa por uma camada de permissão antes de executar.",
      "Delegue trabalho a cinco subagentes integrados (explorador, revisor de código, executor de testes, corretor e designer de UI), cada um com contexto próprio.",
      "Conecte qualquer endpoint compatível com OpenAI ou um runtime local de modelos e troque de modelo com a sessão em execução.",
      "Estenda o próprio desktop com plugins: comandos, painéis, widgets flutuantes, views do painel de trabalho, ferramentas de agente, temas, servidores MCP e serviços em segundo plano.",
      "Os dados ficam nesta máquina: sessões, logs e credenciais permanecem locais e o aplicativo não envia telemetria.",
      "Revise mudanças no painel de diff, acompanhe comandos em segundo plano e reabra qualquer arquivo tocado pela sessão na lista de artefatos.",
      "Execute tarefas agendadas de agente com o aplicativo aberto e renderize cartões interativos dentro da conversa.",
    ],
  },
];
