// The plugin's own browser strings, English first, Chinese when the Control UI's locale is Chinese.
// control-ui.ts resolves them with the SDK's translateControlUiMessage(messagesFor, host.locale, key):
// dotted keys, {name} placeholders, missing keys fall back to English. The pasted text's own labels
// (an image that was not downloaded) come from core/i18n.ts instead, set from the same locale.

export const messages = {
  en: {
    actionLabel: 'Rich Paste',
    taskTitle: 'Rich paste: reading the clipboard',
    proposalTitle: 'Rich paste',
    error: {
      'shared-gateway': 'This Gateway is shared by several people, so its clipboard is not necessarily yours. Rich paste is turned off here.',
      'remote-gateway': 'This Control UI is not open on the Gateway machine, so the clipboard would be read from another computer. If the Gateway really is this machine (for example you open it by its LAN IP), set allowRemoteBrowser to true in the plugin config.',
      'unsupported-platform': 'Rich paste reads the macOS clipboard; this Gateway does not run on macOS.',
      'empty-clipboard': 'The clipboard is empty; there is nothing to paste.',
      'read-failed': 'Could not read the clipboard: {detail}',
      'save-failed': 'Could not save the paste file: {detail}',
      'plan-failed': 'Could not work out what to paste: {detail}',
      unexpected: 'Rich paste failed: {detail}',
      disconnected: 'Rich paste needs a live Gateway connection.',
      'no-write': 'Rich paste saves files on the Gateway, which needs the operator.write scope; this connection does not have it.'
    }
  },
  zh: {
    actionLabel: '富粘贴',
    taskTitle: '富粘贴：正在读剪贴板',
    proposalTitle: '富粘贴',
    error: {
      'shared-gateway': '这个 Gateway 由多人共用，剪贴板不一定是你的。这里不提供富粘贴。',
      'remote-gateway': '这个控制界面不是开在 Gateway 所在的机器上，读到的会是另一台电脑的剪贴板。如果 Gateway 确实就在这台机器（比如你是用局域网 IP 打开的），把插件配置里的 allowRemoteBrowser 设为 true。',
      'unsupported-platform': '富粘贴读的是 macOS 剪贴板；这个 Gateway 不在 macOS 上运行。',
      'empty-clipboard': '剪贴板是空的，没有可贴的内容。',
      'read-failed': '读剪贴板失败：{detail}',
      'save-failed': '保存粘贴文件失败：{detail}',
      'plan-failed': '算不出要贴什么：{detail}',
      unexpected: '富粘贴失败：{detail}',
      disconnected: '富粘贴需要连着 Gateway。',
      'no-write': '富粘贴要在 Gateway 上存文件，需要 operator.write 权限；当前连接没有。'
    }
  }
} as const

/** The dictionary for a locale; the SDK helper falls back to English for anything missing. */
export function messagesFor(locale: string): (typeof messages)['en'] | (typeof messages)['zh'] {
  return locale.toLowerCase().startsWith('zh') ? messages.zh : messages.en
}