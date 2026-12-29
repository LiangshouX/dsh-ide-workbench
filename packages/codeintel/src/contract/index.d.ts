export type {
  WorkbenchClientContract,
  EditorSeam,
  ExtensionSlot,
  DocumentInfo,
  CommandItem,
  CmRuntime,
} from './client-api.js'
export type { WorkbenchHostApi } from './host-api.js'

export declare const CONTRACT_VERSION: 1
export declare const HOST_SERVICE: 'ideWorkbenchHost'

export declare const SLOT_KEYS: {
  readonly editorBridge: 'ide-workbench:editor-bridge'
  readonly statusItem: 'ide-workbench:status-item'
  readonly settingsSection: 'ide-workbench:settings-section'
  readonly commandItem: 'ide-workbench:command-item'
}

export declare const CORE_PRIORITY: 0
export declare const CODEINTEL_PRIORITY: 100

export declare function mergeExtensionSlots<T = unknown>(
  contributions: ReadonlyArray<ReadonlyArray<{
    readonly key: string
    readonly priority: number
    readonly extensions: ReadonlyArray<T>
  }>>,
): T[]
