export type SecretRequest = { name: string; reason: string; toolUseId?: string }

declare module 'claude-code' {
  interface PluginState {
    blindfold: {
      secrets: Record<string, string>
      pending: SecretRequest[]
      draft: Record<string, string>
      retired: [string, string][]
      outcomes: Record<string, 'stored' | 'declined'>
      shown: string[]
    }
  }
}
