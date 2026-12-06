import type { ThemePreference } from '../../desktop/service/appearance.mjs'
import type { UiLanguage } from '../../desktop/service/language.mjs'

export type AgentId = 'codex' | 'claude' | 'antigravity' | 'opencode' | 'kimi' | 'shell'
export type Effort = 'medium' | 'high' | 'xhigh' | 'max'
export interface AgentInfo { id: AgentId; label: string; color: string; available: boolean; subscription: boolean }
export interface ChatSession {
  skillEvidenceVersion?: number
  id: string; name: string; agent: AgentId; cwd: string; bypass: boolean
  /** The footer menu can also choose low for a Claude chat. */
  effort?: Effort | 'low'
  /** The model chosen in the chat footer; the CLI's default when absent. */
  model?: string
  status: 'starting' | 'running' | 'stopped' | 'exited'; createdAt: string
  lastOutputAt: string | null; lastInputAt: string | null; nativeId: string | null
  attention: boolean; cols: number; rows: number; exitCode?: number | null
  activity: 'idle' | 'working' | 'waiting'; unread: boolean; completionVersion: number
  tabOrder: number; tabColor: string | null; group: string | null
  open: boolean; pinned: boolean; updatedAt: string; preview?: string; hasConversation?: boolean; restoreError?: string | null
  handoffSnooze?: { never?: boolean; until?: string } | null
  contextUsage?: ContextUsage
}
export interface ContextUsage {
  usedTokens: number | null; limitTokens: number | null; source: AgentId
  updatedAt: string | null; reason: 'waiting' | 'compacted' | 'unavailable'
}
export interface RecentProject { path: string; name: string; sources: ('workspace' | 'mrmak' | 'claude' | 'codex')[]; pinned: boolean; lastUsedAt: string | null }
export interface ProjectResult { path: string; name: string; kind: 'video' | 'html' | 'pdf' | 'text' | 'archive' | 'document' }
export interface GalleryProject extends RecentProject { cover: string | null; results: ProjectResult[] }
export interface ProjectGallery { projects: GalleryProject[]; covers: Record<string, string> }
export interface Handoff { status: 'summarizing' | 'opening' | 'done' | 'failed'; error?: string | null; sessionId?: string | null; file?: string | null; at: string }
export interface Notice { id: string; sessionId: string; name: string; kind: string; text: string; at: string }
export interface BentoNotification {
  id: string; ref: number; source: string; app: string; title: string; chatId?: string; at: string | null
  kind: 'manual' | 'question' | 'completion' | 'unread' | 'external'
}
export interface Operation { id: string; text: string; status: string; result?: string; at: string; images?: string[]; conversationId?: number; contextRevision?: number; route?: string; voiceResult?: string; notificationDetail?: string }
export interface CoordinatorConversation { conversationId: number; contextRevision: number }
export interface ContextSource { path: string; available: boolean; text?: string; truncated?: boolean }
export interface LocalContext {
  computer: { os: string; release: string; architecture: string; logicalCpus: number; memoryGiB: number }
  day: { date: string; timeZone: string; observedAt: string }
  profile: ContextSource[]; daily: ContextSource
}
export interface Settings { defaultAgent: AgentId; transcribeProvider?: 'local' | 'openai' | 'openrouter' | 'off'; defaultBypass: boolean; defaultEffort?: Effort; terminalFontSize?: number; terminalAppearance?: 'focus' | 'original'; workspaceTheme?: ThemePreference; chatTheme?: ThemePreference; uiLanguage?: UiLanguage; selectedId?: string | null; coordinatorEffort?: 'medium' | 'high'; voiceName?: string; voiceStyle?: string; showTalkMascot?: boolean; handoffAfter?: number; handoffAt?: number; terminalOptionMeta?: boolean; collapsedGroups?: string[]; groupColors?: Record<string, string>; systemEvents?: SystemEventsMode }
export type SystemEventsMode = 'full' | 'compact' | 'hidden'
export interface VoiceOwner { clientId: string; surface: 'talk' }
export interface ChatScope { kind: 'group' | 'project' | 'session'; value: string; label: string }
export interface FileEntry { name: string; path: string; directory: boolean; size: number; modifiedAt: string | null }
export interface Folder { path: string; parent: string; entries: FileEntry[]; truncated: boolean; mode: string }
export interface FolderMapData { path: string; name: string; parent: string; size: number; complete: boolean; children: { name: string; path: string; directory: boolean; size: number; files: number }[] }
export interface Preview { path: string; name: string; size: number; kind: 'document' | 'image' | 'video' | 'audio' | 'text' | 'unsupported' | 'diff' | 'map'; url?: string; text?: string; revision?: string; reason?: string; map?: FolderMapData }
export type DesktopSidebarSide = 'left' | 'right'
export interface DesktopSidebarState {
  available: boolean; enabled: boolean; side: DesktopSidebarSide; docked: boolean; error?: string
}
export interface DesktopState {
  sidebar: DesktopSidebarState
  ready: boolean; connected: boolean; error: string | null; repo: string; contentBase: string
  agents: AgentInfo[]; sessions: ChatSession[]; selectedId: string | null; notices: Notice[]; notifications: BentoNotification[]
  chatScope: ChatScope | null; settings: Settings; coordinator: string; coordinatorConversation: CoordinatorConversation; voice: { configured: boolean; owner: VoiceOwner | null }
  operations: Operation[]; preview: Preview | null
  voiceHistory: { id: string; at: string; captions: { role: 'user' | 'assistant'; text: string; start: number; end: number }[] }[]
}
export interface ServiceEvent {
  sidebar?: DesktopSidebarState
  type: string; id?: string; data?: string; sequence?: number; cols?: number; rows?: number; session?: ChatSession; sessions?: ChatSession[]
  selectedId?: string; sessionId?: string; state?: string; error?: string; notice?: Notice
  notifications?: BentoNotification[]; operation?: Operation; settings?: Settings; owner?: VoiceOwner | null; window?: string; route?: string; preview?: Preview; handoff?: Handoff
  chatScope?: ChatScope | null; coordinatorConversation?: CoordinatorConversation; operations?: Operation[]; voiceHistory?: DesktopState['voiceHistory']; voiceOwner?: VoiceOwner | null
}
