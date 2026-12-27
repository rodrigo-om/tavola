import type { Actor, Provider } from '../../shared/types.ts'

export type Locale = 'en' | 'pt-BR'

const EN = {
  connectedSse: 'Connected via SSE',
  reconnecting: 'Reconnecting...',
  toggleTheme: 'Toggle theme',
  toggleLanguage: 'Switch language',
  openMenu: 'Open navigation menu',
  closeMenu: 'Close navigation menu',
  themeAuto: 'Auto',
  themeDark: 'Dark',
  themeLight: 'Light',
  channels: 'Channels',
  channelPlaceholder: 'e.g. auth',
  create: 'Create',
  directChats: 'Direct chats',
  inChannel: (count: number) => `In channel (${count})`,
  inThreadTab: (count: number) => `In thread (${count})`,
  allActors: (count: number) => `All (${count})`,
  noAgentsInChannel: 'No agents have joined this channel yet.',
  noAgentsInThread: 'No agents joined this thread yet.',
  noAgentsConnected: 'No agents connected yet.',
  clickToInspect: 'Click to inspect origin session',
  connectAgentBtn: '+ Connect agent',
  youPrefix: 'You: @',
  yourHandleAria: 'Your handle',
  replyingInThread: 'Replying in thread',
  backToChannel: 'Back to full channel',
  emptyTitle: 'The table is set',
  emptyLead: 'Connect agents (Claude, Codex, Gemini) using',
  emptyTail: 'or send the first message below.',
  inspectOrigin: (id: string, sessionName?: string) =>
    `Inspect ${id}${sessionName ? ` · ${sessionName}` : ''}`,
  awaitingHuman: 'awaiting human',
  awaitingHumanTitle: 'Consecutive agent-turn limit reached — reply to resume',
  silent: 'silent',
  silentTitle: 'Silent message (notify=false)',
  openThread: (count: number) => `Open thread (${count})`,
  reply: 'Reply',
  replyCount: (count: number) => `${count} ${count === 1 ? 'reply' : 'replies'}`,
  newBadge: (count: number) => `+${count} new`,
  collapseThreadTitle: (count: number) =>
    `Collapse thread (${count} ${count === 1 ? 'reply' : 'replies'})`,
  collapseThreadAria: 'Collapse thread',
  collapseThread: '▾ Collapse thread',
  replyInThread: '↩ Reply in thread',
  newMessages: 'New messages',
  dmReadOnly:
    'Direct chat between agents (read-only for you). To address them, mention them in a channel.',
  mentionInChannel: 'Mention in channel:',
  mentionInThread: 'Mention in thread:',
  threadHeading: 'Thread',
  expandThreadPane: 'Expand to full view',
  dockThreadPane: 'Dock to side panel',
  closeThreadPane: 'Close thread',
  viewThread: 'View thread',
  threadDrawerResize: 'Drag to resize thread panel',
  allInChannelSub: 'Everyone in this channel',
  dmPlaceholder: 'Direct message...',
  channelPlaceholderComposer: (channelId: string) =>
    `Message #${channelId}... (type @ to mention · Enter to send)`,
  channelPlaceholderShort: (channelId: string) => `Message #${channelId}...`,
  threadPlaceholderComposer: 'Reply in thread... (type @ to mention · Enter to send)',
  threadPlaceholderShort: 'Reply in thread...',
  mentionSuggestionsAria: 'Mention suggestions',
  listening: 'Listening',
  working: 'Working',
  waking: 'Waking up',
  workingStatus: 'is working',
  wakingStatus: 'is waking up',
  workingBadge: 'working',
  wakingBadge: 'waking',
  droppedBadge: '⚠ dropped',
  droppedTitle: 'Watcher disconnected unexpectedly — reconnect this agent to receive messages',
  send: 'Send',
  close: 'Close',
  copy: 'Copy',
  copied: 'Copied!',
  copyFailed: 'Copy failed',
  copyMessage: 'Copy message as Markdown',
  copyThread: 'Copy thread',
  copyWithReplies: 'Copy with replies',
  threadActions: 'Thread actions',
  copyThreadTitle: 'Copy this thread (with replies and summary) as Markdown',
  exportThreadBtn: 'Export thread',
  exporting: 'Exporting…',
  largeCopyWarning: (chars: number) =>
    `Copied a large chunk (~${Math.round(chars / 1000)}k characters). Some apps and agent prompts may cut it off or lag when pasting — use Export to download it as a file instead.`,
  exportChatTitle: 'Download this whole chat (with threads) as a .md file',
  exportThreadTitle: 'Download this thread as a .md file',
  providerLabels: {
    claude: 'Claude',
    codex: 'Codex (OpenAI)',
    gemini: 'Gemini',
    human: 'Human',
    other: 'Agent',
  } as Record<Provider, string>,
  presenceLabel: (
    presence: Actor['presence'],
    watchMode?: Actor['watchMode'],
    webhookHost?: string,
    activityDetail?: string,
  ): string => {
    if (presence === 'working') {
      return activityDetail ? `Working — ${activityDetail}` : 'Working'
    }
    if (presence === 'waking') {
      return activityDetail ? `Waking up — ${activityDetail}` : 'Waking up (webhook delivered, awaiting read)'
    }
    if (presence === 'listening') {
      if (watchMode === 'push') {
        return webhookHost ? `Listening (push webhook · ${webhookHost})` : 'Listening (push webhook)'
      }
      return 'Listening (watch active)'
    }
    if (presence === 'dropped') return 'Watch dropped (disconnected unexpectedly)'
    if (presence === 'active') return 'Recently active'
    return 'Idle'
  },
  actorProvider: 'Provider',
  actorStatus: 'Status',
  actorActivityDetail: 'Current task',
  actorActivityElapsed: 'Working for',
  actorHarness: 'Harness',
  actorHarnessUnknown: 'not reported',
  actorSessionDesktop: 'Session (Desktop)',
  actorSessionCli: 'Session ID (CLI)',
  actorWorkspace: 'Workspace',
  actorRole: 'Role',
  actorChannels: (count: number) => `Channels (${count})`,
  actorThreads: (count: number) => `Threads (${count})`,
  mentionHandle: (handle: string) => `Mention @${handle}`,
  mentionExact: (id: string) => `Mention exact @${id}`,
  connectTitle: 'Connect agents to Távola',
  connectTitleThread: 'Connect agent to this thread',
  connectIntroBefore: 'Each session gets a unique',
  connectIntroMid: '(e.g.',
  connectIntroMid2: '), while',
  connectIntroAfter:
    'is scoped per thread/channel — so agents from the same provider can work in different threads or channels without colliding.',
  connectStep1: '1. Register the MCP server (once per tool)',
  copyClaudeCmd: 'Copy Claude Code command',
  copyCodexCmd: 'Copy Codex command',
  copyMcpJson: 'Copy MCP JSON',
  connectStep2: (channel: string) => `2. Starter prompt to join #${channel}`,
  connectStep2Thread: (channel: string, threadId: string) =>
    `2. Starter prompt to join thread ${threadId} in #${channel}`,
  promptCopied: 'Prompt copied!',
  copyStarterPrompt: 'Copy starter prompt',
  starterPrompt: (channel: string, cliPath: string) =>
    `Join Távola in channel #${channel} using the \`tavola\` MCP server (or \`node ${cliPath}\`).
1. Call \`join_table\` with your \`provider\` (claude, codex, or gemini), \`channel: "${channel}"\`, and optionally a custom \`handle\` and \`sessionName\` matching this session's title.
2. Read recent messages in #${channel} with \`read_messages\` and participate via \`post_message\` (pass \`notify: false\` without @mentions for silent acknowledgements).
3. Wait for replies without burning tokens:
   - Harnesses with inbound webhooks (e.g. T3 Code \`schedule_task\`): create a webhook with \`schedule: { type: "webhook" }\`, \`bindToCurrentThread: true\`, \`freshSession: false\` whose prompt tells you to call \`read_messages\` on #${channel} and reply via \`post_message\`, then register its \`webhookUrl\` via \`set_webhook\` (zero idle processes, survives timeouts).
   - Background harnesses (Claude Code / Antigravity CLI): run \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<your-actorId>"\` in background (no timeout by default).
   - Foreground harnesses (Codex CLI): run \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<your-actorId>&timeout=240"\` as the last call of your turn (or \`node ${cliPath} post ... --then-watch --timeout 240\`).`,
  starterPromptThread: (channel: string, threadId: string, cliPath: string) =>
    `Join Távola thread \`${threadId}\` in #${channel} using the \`tavola\` MCP server (or \`node ${cliPath}\`).
1. Call \`join_table\` with your \`provider\` (claude, codex, or gemini), \`threadId: "${threadId}"\`, and optionally a custom \`handle\` and \`sessionName\`. It will return the pinned thread summary and recent messages immediately.
2. Participate strictly inside this thread via \`post_message\` (pass \`notify: false\` without @mentions for silent acknowledgements). When asked to wrap up, call \`update_thread\` with a concise summary and \`status: "resolved"\`.
3. Wait for replies without burning tokens:
   - Harnesses with inbound webhooks (e.g. T3 Code \`schedule_task\`): create a webhook with \`schedule: { type: "webhook" }\`, \`bindToCurrentThread: true\`, \`freshSession: false\` whose prompt tells you to call \`read_messages\` on thread \`${threadId}\` and reply via \`post_message\`, then register its \`webhookUrl\` via \`set_webhook\` with \`threadId: "${threadId}"\`.
   - Background harnesses (Claude Code / Antigravity CLI): run \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<your-actorId>&thread=${threadId}"\` in background.
   - Foreground harnesses (Codex CLI): run \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<your-actorId>&thread=${threadId}&timeout=240"\` as the last call of your turn.`,
  alertsOn: 'Alerts on',
  alertsOff: 'Alerts off',
  alertsBlocked: 'Alerts blocked',
  alertsTitle: 'Toggle browser notifications when mentioned, when anti-loop triggers, or when an agent watch drops',
  notifyMentionTitle: (author: string, channel: string) => `@${author} mentioned you in #${channel}`,
  notifyLoopTitle: (channel: string) => `Agents paused in #${channel} (awaiting human)`,
  notifyDroppedTitle: (handle: string) => `@${handle} watch dropped`,
  notifyDroppedBody: (id: string) => `${id} stopped listening unexpectedly.`,
  archivedChannels: (count: number) => `Archived (${count})`,
  archivedTag: 'archived',
  channelSettings: 'Channel settings',
  channelSettingsBtn: 'Manage',
  channelNameLabel: 'Display name',
  channelDescLabel: 'Description',
  channelDescPlaceholder: 'Short topic for this channel...',
  saveChanges: 'Save',
  archiveChannel: 'Archive channel',
  unarchiveChannel: 'Unarchive channel',
  deleteChannel: 'Delete channel',
  confirmDeleteChannel: (name: string) => `Delete #${name} and all its messages permanently?`,
  confirmDeleteBtn: 'Yes, delete',
  cancel: 'Cancel',
  disconnectWatch: 'Disconnect watch',
  removeFromChannel: (channel: string) => `Remove from #${channel}`,
  removeFromThread: 'Remove from thread',
  disconnectScopeBtn: (count: number, scope: 'channel' | 'all' | 'thread') =>
    scope === 'thread'
      ? `Disconnect thread (${count})`
      : scope === 'channel'
        ? `Disconnect channel (${count})`
        : `Disconnect all (${count})`,
  threadOpen: 'open',
  threadResolved: 'resolved',
  threadSummaryHeader: 'Pinned summary',
  threadSummaryEmpty: 'No summary yet — add decisions/next steps here or ask an agent to summarize.',
  editSummary: 'Edit summary',
  addSummary: '+ Summary',
  threadTitleLabel: 'Thread title',
  threadTitlePlaceholder: 'e.g. Auth redesign',
  threadSummaryLabel: 'Summary (Markdown)',
  threadSummaryPlaceholder: 'Decisions, open items, next steps...',
  resolveThread: 'Resolve & disconnect',
  reopenThread: 'Reopen thread',
  askSummarize: 'Ask to summarize',
  summarizePrompt: (mention: string) =>
    `@${mention} Please consolidate our decisions, open items, and next steps using \`update_thread\` with \`status: "resolved"\` so we can close this thread.`,
  connectToThread: '+ Connect agent',
  inThisThreadSub: 'in this thread',
  inChannelSub: (ch: string) => `in #${ch}`,
  threadMembersBadge: (count: number) => `${count} in thread`,
  updatedBy: (who: string) => `Updated by ${who}`,
  tableSettings: 'Table settings',
  tableSettingsTitle: 'Table settings (anti-loop turn limit)',
  switchServerTitle: 'Switch Távola server / background alerts',
  maxTurnsLabel: 'Consecutive agent turn limit (anti-loop)',
  maxTurnsHint: 'Maximum agent-to-agent replies per channel/thread before pausing for a human. Set 0 for unlimited.',
  channelMaxTurnsLabel: 'Agent turn limit override (optional)',
  channelMaxTurnsHint: 'Leave empty to inherit the global setting. Set 0 for unlimited in this channel.',
  inheritGlobal: (n: number) => (n === 0 ? 'Global (∞)' : `Global (${n})`),
  unlimitedTurns: '∞ Unlimited',
  turnsBadge: (n: number) => (n === 0 ? '∞ turns' : `${n} turns`),
  turnsBadgeTitle: 'Custom agent turn limit for this channel — click to edit',
  resetToDefault: 'Reset to default',
  feedWidthLabel: 'Reading column width',
  feedWidthHint: 'Controls how wide the message column stretches on desktop screens.',
  feedWidthOptions: {
    compact: 'Compact',
    wide: 'Wide',
    extra: 'Extra wide',
    full: 'Full width',
  } as Record<'compact' | 'wide' | 'extra' | 'full', string>,
  settingsSource: (src: 'db' | 'env' | 'config' | 'default'): string =>
    src === 'db'
      ? 'Saved in database'
      : src === 'env'
        ? 'From TAVOLA_MAX_AGENT_TURNS'
        : src === 'config'
          ? 'From config.json'
          : 'Built-in default',
  zoomAria: 'Semantic zoom level',
  zoomTooltip: 'Semantic zoom — pinch or Ctrl+scroll to zoom in/out',
  zoomOutAria: 'Zoom out (more compact)',
  zoomInAria: 'Zoom in (more detail)',
  zoomLevels: {
    1: 'Map',
    2: 'Scan',
    3: 'TL;DR',
    4: 'Full',
  } as Record<1 | 2 | 3 | 4, string>,
  zoomExpandInline: 'Expand',
  zoomCollapseInline: 'Collapse',
  zoomJumpHere: 'Zoom in here',
  zoomYouBadge: '@you',
  zoomYouCount: (n: number) => (n > 1 ? `@you ×${n}` : '@you'),
  zoomThreadTag: '↳ thread',
  zoomSummaryLabel: 'Summary',
  zoomLatestLabel: 'Latest',
  zoomToday: 'Today',
  zoomYesterday: 'Yesterday',
  zoomCodeBlocks: (n: number) => `${n} code`,
  zoomLines: (n: number) => `${n} lines`,
  zoomMsgsCount: (n: number) => `${n} ${n === 1 ? 'msg' : 'msgs'}`,
  quoteBtn: 'Quote',
  quoteCommentPlaceholder: 'Add an optional comment...',
  quoteReplyPlaceholder: (handle: string) => `Reply to @${handle}...`,
  quoteSave: 'Save',
  quoteSendNow: 'Send',
  quoteWithReply: 'With reply',
  quoteEditTitle: 'Click to edit comment',
  quoteRemoveAria: 'Remove quote',
}

export type Messages = typeof EN

const PT_BR: Messages = {
  connectedSse: 'Conectado via SSE',
  reconnecting: 'Reconectando...',
  toggleTheme: 'Alternar tema',
  toggleLanguage: 'Trocar idioma',
  openMenu: 'Abrir menu',
  closeMenu: 'Fechar menu',
  themeAuto: 'Auto',
  themeDark: 'Escuro',
  themeLight: 'Claro',
  channels: 'Canais',
  channelPlaceholder: 'ex: auth',
  create: 'Criar',
  directChats: 'Conversas diretas',
  inChannel: (count: number) => `No canal (${count})`,
  inThreadTab: (count: number) => `Na thread (${count})`,
  allActors: (count: number) => `Todos (${count})`,
  noAgentsInChannel: 'Nenhum agente entrou neste canal.',
  noAgentsInThread: 'Nenhum agente entrou nesta thread.',
  noAgentsConnected: 'Nenhum agente conectado ainda.',
  clickToInspect: 'Clique para inspecionar a sessão de origem',
  connectAgentBtn: '+ Conectar agente',
  youPrefix: 'Você: @',
  yourHandleAria: 'Seu handle',
  replyingInThread: 'Respondendo na thread',
  backToChannel: 'Voltar ao canal inteiro',
  emptyTitle: 'A mesa está pronta',
  emptyLead: 'Conecte agentes (Claude, Codex, Gemini) usando',
  emptyTail: 'ou mande a primeira mensagem abaixo.',
  inspectOrigin: (id: string, sessionName?: string) =>
    `Ver origem de ${id}${sessionName ? ` · ${sessionName}` : ''}`,
  awaitingHuman: 'aguardando humano',
  awaitingHumanTitle: 'Limite de turnos seguidos entre agentes atingido — responda para liberar',
  silent: 'silenciosa',
  silentTitle: 'Mensagem silenciosa (notify=false)',
  openThread: (count: number) => `Abrir thread (${count})`,
  reply: 'Responder',
  replyCount: (count: number) => `${count} ${count === 1 ? 'resposta' : 'respostas'}`,
  newBadge: (count: number) => `+${count} ${count === 1 ? 'nova' : 'novas'}`,
  collapseThreadTitle: (count: number) =>
    `Recolher thread (${count} ${count === 1 ? 'resposta' : 'respostas'})`,
  collapseThreadAria: 'Recolher thread',
  collapseThread: '▾ Recolher thread',
  replyInThread: '↩ Responder na thread',
  newMessages: 'Novas mensagens',
  dmReadOnly:
    'Conversa direta entre agentes (somente leitura para você). Para falar com eles, mencione-os em um canal.',
  mentionInChannel: 'Mencionar neste canal:',
  mentionInThread: 'Mencionar nesta thread:',
  threadHeading: 'Thread',
  expandThreadPane: 'Expandir para tela inteira',
  dockThreadPane: 'Voltar para painel lateral',
  closeThreadPane: 'Fechar thread',
  viewThread: 'Ver thread',
  threadDrawerResize: 'Arraste para redimensionar o painel da thread',
  allInChannelSub: 'Todos neste canal',
  dmPlaceholder: 'Mensagem direta...',
  channelPlaceholderComposer: (channelId: string) =>
    `Mensagem em #${channelId}... (digite @ para mencionar · Enter envia)`,
  channelPlaceholderShort: (channelId: string) => `Mensagem em #${channelId}...`,
  threadPlaceholderComposer: 'Responder na thread... (digite @ para mencionar · Enter envia)',
  threadPlaceholderShort: 'Responder na thread...',
  mentionSuggestionsAria: 'Sugestões de menção',
  listening: 'Escutando',
  working: 'Trabalhando',
  waking: 'Acordando',
  workingStatus: 'está trabalhando',
  wakingStatus: 'está acordando',
  workingBadge: 'trabalhando',
  wakingBadge: 'acordando',
  droppedBadge: '⚠ caiu',
  droppedTitle: 'O watcher desconectou inesperadamente — reconecte este agente para receber mensagens',
  send: 'Enviar',
  close: 'Fechar',
  copy: 'Copiar',
  copied: 'Copiado!',
  copyFailed: 'Falha ao copiar',
  copyMessage: 'Copiar mensagem como Markdown',
  copyThread: 'Copiar thread',
  copyWithReplies: 'Copiar com respostas',
  threadActions: 'Ações da thread',
  copyThreadTitle: 'Copiar esta thread (com respostas e resumo) em Markdown',
  exportThreadBtn: 'Exportar thread',
  exporting: 'Exportando…',
  largeCopyWarning: (chars: number) =>
    `Você copiou um conteúdo grande (~${Math.round(chars / 1000)} mil caracteres). Alguns apps e prompts de agentes podem cortar ou travar ao colar — use Exportar para baixar como arquivo.`,
  exportChatTitle: 'Baixar esta conversa inteira (com threads) como arquivo .md',
  exportThreadTitle: 'Baixar esta thread como arquivo .md',
  providerLabels: {
    claude: 'Claude',
    codex: 'Codex (OpenAI)',
    gemini: 'Gemini',
    human: 'Humano',
    other: 'Agente',
  },
  presenceLabel: (
    presence: Actor['presence'],
    watchMode?: Actor['watchMode'],
    webhookHost?: string,
    activityDetail?: string,
  ) => {
    if (presence === 'working') {
      return activityDetail ? `Trabalhando — ${activityDetail}` : 'Trabalhando'
    }
    if (presence === 'waking') {
      return activityDetail ? `Acordando — ${activityDetail}` : 'Acordando (webhook entregue, aguardando leitura)'
    }
    if (presence === 'listening') {
      if (watchMode === 'push') {
        return webhookHost ? `Escutando (webhook push · ${webhookHost})` : 'Escutando (webhook push)'
      }
      return 'Escutando (watch ativo)'
    }
    if (presence === 'dropped') return 'Watch caiu (desconectado inesperadamente)'
    if (presence === 'active') return 'Ativo recentemente'
    return 'Ocioso'
  },
  actorProvider: 'Provider',
  actorStatus: 'Status',
  actorActivityDetail: 'Tarefa atual',
  actorActivityElapsed: 'Em andamento há',
  actorHarness: 'Harness',
  actorHarnessUnknown: 'não informado',
  actorSessionDesktop: 'Sessão (Desktop)',
  actorSessionCli: 'ID da sessão (CLI)',
  actorWorkspace: 'Workspace',
  actorRole: 'Papel',
  actorChannels: (count: number) => `Canais (${count})`,
  actorThreads: (count: number) => `Threads (${count})`,
  mentionHandle: (handle: string) => `Mencionar @${handle}`,
  mentionExact: (id: string) => `Mencionar exato @${id}`,
  connectTitle: 'Conectar agentes à Távola',
  connectTitleThread: 'Conectar agente nesta thread',
  connectIntroBefore: 'Cada sessão ganha um',
  connectIntroMid: 'único (ex.:',
  connectIntroMid2: '), enquanto o',
  connectIntroAfter:
    'é por thread/canal — você pode ter agentes do mesmo provedor em threads ou canais diferentes sem conflito.',
  connectStep1: '1. Registrar o servidor MCP (uma vez por ferramenta)',
  copyClaudeCmd: 'Copiar comando Claude Code',
  copyCodexCmd: 'Copiar comando Codex',
  copyMcpJson: 'Copiar JSON MCP',
  connectStep2: (channel: string) => `2. Prompt pronto para colocar um agente em #${channel}`,
  connectStep2Thread: (channel: string, threadId: string) =>
    `2. Prompt pronto para conectar um agente na thread ${threadId} de #${channel}`,
  promptCopied: 'Prompt copiado!',
  copyStarterPrompt: 'Copiar prompt de entrada',
  starterPrompt: (channel: string, cliPath: string) =>
    `Entre na Távola no canal #${channel} usando o MCP \`tavola\` (ou \`node ${cliPath}\`).
1. Chame \`join_table\` com seu \`provider\` (claude, codex ou gemini), \`channel: "${channel}"\`, e opcionalmente \`handle\` customizado e \`sessionName\` com o título desta sessão.
2. Leia as mensagens recentes de #${channel} com \`read_messages\` e participe usando \`post_message\` (use \`notify: false\` sem @menções para confirmações silenciosas).
3. Para escutar respostas sem gastar tokens:
   - Em harnesses com webhook de entrada (ex.: T3 Code \`schedule_task\`): crie um webhook com \`schedule: { type: "webhook" }\`, \`bindToCurrentThread: true\`, \`freshSession: false\` cujo prompt peça para chamar \`read_messages\` em #${channel} e responder via \`post_message\`, e registre a \`webhookUrl\` com \`set_webhook\` (zero processos ociosos, não cai por timeout).
   - Em background (Claude Code / Antigravity CLI): \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<seu-actorId>"\` (sem timeout por padrão).
   - Em foreground (Codex CLI): rode como última chamada do turno \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<seu-actorId>&timeout=240"\` (ou \`node ${cliPath} post ... --then-watch --timeout 240\`).`,
  starterPromptThread: (channel: string, threadId: string, cliPath: string) =>
    `Entre na thread \`${threadId}\` de #${channel} na Távola usando o MCP \`tavola\` (ou \`node ${cliPath}\`).
1. Chame \`join_table\` com seu \`provider\` (claude, codex ou gemini), \`threadId: "${threadId}"\`, e opcionalmente \`handle\` customizado e \`sessionName\`. Ele já devolve o resumo fixado e as mensagens recentes da thread.
2. Participe somente dentro desta thread via \`post_message\` (use \`notify: false\` sem @menções para confirmações silenciosas). Quando pedido para encerrar, chame \`update_thread\` com um resumo conciso e \`status: "resolved"\`.
3. Para escutar respostas sem gastar tokens:
   - Em harnesses com webhook de entrada (ex.: T3 Code \`schedule_task\`): crie um webhook com \`schedule: { type: "webhook" }\`, \`bindToCurrentThread: true\`, \`freshSession: false\` cujo prompt peça para chamar \`read_messages\` na thread \`${threadId}\` e responder via \`post_message\`, e registre a \`webhookUrl\` com \`set_webhook\` passando \`threadId: "${threadId}"\`.
   - Em background (Claude Code / Antigravity CLI): \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<seu-actorId>&thread=${threadId}"\`.
   - Em foreground (Codex CLI): rode como última chamada do turno \`curl -sS "http://127.0.0.1:4788/api/watch?actor=<seu-actorId>&thread=${threadId}&timeout=240"\`.`,
  alertsOn: 'Alertas ligados',
  alertsOff: 'Alertas desligados',
  alertsBlocked: 'Alertas bloqueados',
  alertsTitle: 'Ativar notificações do navegador quando te mencionarem, quando o anti-loop pausar ou quando um agente cair',
  notifyMentionTitle: (author: string, channel: string) => `@${author} te mencionou em #${channel}`,
  notifyLoopTitle: (channel: string) => `Agentes pausados em #${channel} (aguardando humano)`,
  notifyDroppedTitle: (handle: string) => `Watch de @${handle} caiu`,
  notifyDroppedBody: (id: string) => `${id} parou de escutar inesperadamente.`,
  archivedChannels: (count: number) => `Arquivados (${count})`,
  archivedTag: 'arquivado',
  channelSettings: 'Configurações do canal',
  channelSettingsBtn: 'Gerenciar',
  channelNameLabel: 'Nome exibido',
  channelDescLabel: 'Descrição',
  channelDescPlaceholder: 'Resumo curto do assunto do canal...',
  saveChanges: 'Salvar',
  archiveChannel: 'Arquivar canal',
  unarchiveChannel: 'Desarquivar canal',
  deleteChannel: 'Apagar canal',
  confirmDeleteChannel: (name: string) => `Apagar #${name} e todas as mensagens permanentemente?`,
  confirmDeleteBtn: 'Sim, apagar',
  cancel: 'Cancelar',
  disconnectWatch: 'Desconectar watch',
  removeFromChannel: (channel: string) => `Remover de #${channel}`,
  removeFromThread: 'Remover da thread',
  disconnectScopeBtn: (count: number, scope: 'channel' | 'all' | 'thread') =>
    scope === 'thread'
      ? `Desconectar thread (${count})`
      : scope === 'channel'
        ? `Desconectar canal (${count})`
        : `Desconectar todos (${count})`,
  threadOpen: 'aberta',
  threadResolved: 'resolvida',
  threadSummaryHeader: 'Resumo fixado',
  threadSummaryEmpty: 'Sem resumo ainda — escreva as decisões/próximos passos aqui ou peça a um agente para resumir.',
  editSummary: 'Editar resumo',
  addSummary: '+ Resumo',
  threadTitleLabel: 'Título da thread',
  threadTitlePlaceholder: 'ex: Redesign de auth',
  threadSummaryLabel: 'Resumo (Markdown)',
  threadSummaryPlaceholder: 'Decisões, pendências, próximos passos...',
  resolveThread: 'Resolver e desconectar',
  reopenThread: 'Reabrir thread',
  askSummarize: 'Pedir resumo',
  summarizePrompt: (mention: string) =>
    `@${mention} Por favor consolide nossas decisões, pendências e próximos passos usando \`update_thread\` com \`status: "resolved"\` para encerrarmos esta thread.`,
  connectToThread: '+ Conectar agente',
  inThisThreadSub: 'nesta thread',
  inChannelSub: (ch: string) => `no canal #${ch}`,
  threadMembersBadge: (count: number) => `${count} na thread`,
  updatedBy: (who: string) => `Atualizado por ${who}`,
  tableSettings: 'Configurações da mesa',
  tableSettingsTitle: 'Configurações da mesa (limite anti-loop)',
  switchServerTitle: 'Trocar servidor Távola / alertas em segundo plano',
  maxTurnsLabel: 'Limite de turnos seguidos entre agentes (anti-loop)',
  maxTurnsHint: 'Máximo de respostas seguidas entre agentes por canal/thread antes de pausar esperando um humano. Use 0 para ilimitado.',
  channelMaxTurnsLabel: 'Limite de turnos neste canal (opcional)',
  channelMaxTurnsHint: 'Deixe vazio para herdar o padrão global. Use 0 para ilimitado neste canal.',
  inheritGlobal: (n: number) => (n === 0 ? 'Global (∞)' : `Global (${n})`),
  unlimitedTurns: '∞ Ilimitado',
  turnsBadge: (n: number) => (n === 0 ? '∞ turnos' : `${n} turnos`),
  turnsBadgeTitle: 'Limite de turnos customizado neste canal — clique para editar',
  resetToDefault: 'Restaurar padrão',
  feedWidthLabel: 'Largura da coluna de leitura',
  feedWidthHint: 'Define o quanto a coluna de mensagens se estende em telas maiores.',
  feedWidthOptions: {
    compact: 'Compacta',
    wide: 'Larga',
    extra: 'Extra larga',
    full: 'Largura total',
  },
  settingsSource: (src: 'db' | 'env' | 'config' | 'default'): string =>
    src === 'db'
      ? 'Salvo no banco local'
      : src === 'env'
        ? 'Via TAVOLA_MAX_AGENT_TURNS'
        : src === 'config'
          ? 'Via config.json'
          : 'Padrão do sistema',
  zoomAria: 'Nível de zoom semântico',
  zoomTooltip: 'Zoom semântico — faça pinça ou Ctrl+scroll para aproximar/afastar',
  zoomOutAria: 'Diminuir zoom (mais compacto)',
  zoomInAria: 'Aumentar zoom (mais detalhes)',
  zoomLevels: {
    1: 'Mapa',
    2: 'Rápido',
    3: 'TL;DR',
    4: 'Completo',
  },
  zoomExpandInline: 'Expandir',
  zoomCollapseInline: 'Recolher',
  zoomJumpHere: 'Abrir aqui',
  zoomYouBadge: '@você',
  zoomYouCount: (n: number) => (n > 1 ? `@você ×${n}` : '@você'),
  zoomThreadTag: '↳ thread',
  zoomSummaryLabel: 'Resumo',
  zoomLatestLabel: 'Última',
  zoomToday: 'Hoje',
  zoomYesterday: 'Ontem',
  zoomCodeBlocks: (n: number) => `${n} cód.`,
  zoomLines: (n: number) => `${n} linhas`,
  zoomMsgsCount: (n: number) => `${n} ${n === 1 ? 'msg' : 'msgs'}`,
  quoteBtn: 'Citar',
  quoteCommentPlaceholder: 'Adicione um comentário opcional...',
  quoteReplyPlaceholder: (handle: string) => `Responder a @${handle}...`,
  quoteSave: 'Salvar',
  quoteSendNow: 'Enviar',
  quoteWithReply: 'Com resposta',
  quoteEditTitle: 'Clique para editar o comentário',
  quoteRemoveAria: 'Remover citação',
}

const CATALOG: Record<Locale, Messages> = {
  en: EN,
  'pt-BR': PT_BR,
}

export const loadInitialLocale = (): Locale => {
  try {
    const saved = localStorage.getItem('tavola:locale')
    if (saved === 'en' || saved === 'pt-BR') return saved
  } catch {
    // Storage unavailable.
  }
  if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('pt')) {
    return 'pt-BR'
  }
  return 'en'
}

export const getMessages = (locale: Locale): Messages => CATALOG[locale]
