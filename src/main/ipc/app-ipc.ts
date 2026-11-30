import { app, dialog, ipcMain, net } from 'electron'
import { getMainWindow, showMainWindow } from '../window'
import { hideTrayPopup, onPopupLeave, resizeTrayPopup } from '../notify/tray-popup'
import { IPC } from '../../shared/ipc'
import type { AppService } from '../app-service'
import { exportLogs, openLogsDirectory } from '../logs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, sep } from 'node:path'

export function registerAppIpc(service: AppService): void {
  ipcMain.handle(IPC.appQuit, () => {
    app.quit()
  })
  ipcMain.handle(IPC.appMinimize, () => {
    getMainWindow()?.hide()
  })
  ipcMain.handle(IPC.appOpenLogs, () => openLogsDirectory())
  ipcMain.handle(IPC.appExportLogs, () => exportLogs())
  ipcMain.handle(IPC.gatewayStatus, () => service.gatewayStatus())
  ipcMain.handle(IPC.gatewayRotateToken, () => {
    service.rotateRpcToken()
  })
  ipcMain.handle(IPC.gatewayReload, () => service.reloadGateway())
  ipcMain.handle(IPC.filePickReceiveDir, () => service.pickReceiveDir())
  ipcMain.handle(IPC.filePastePaths, () => service.clipboardPaths())
  ipcMain.handle(IPC.fileReadAsset, async (_event, url: string) => {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const response = await net.fetch(url)
      if (!response.ok) throw new Error(`读取资源失败（HTTP ${response.status}）`)
      return response.arrayBuffer()
    }
    if (parsed.protocol !== 'file:') throw new Error('不支持的资源地址')
    const path = fileURLToPath(parsed)
    const root = join(app.getAppPath(), 'out', 'renderer')
    if (!path.startsWith(root + sep)) throw new Error('资源不在应用目录内')
    const data = readFileSync(path)
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
  })
  ipcMain.handle(IPC.snapshot, () => service.snapshot())
  ipcMain.handle(IPC.messagesList, (_event, request) => service.listMessages(request))
  ipcMain.handle(IPC.messagesSearch, (_event, request) => service.searchMessages(request))
  ipcMain.handle(IPC.messagesAround, (_event, request) => service.messagesAround(request))
  ipcMain.handle(IPC.messageSend, (_event, request) => service.sendText(request))
  ipcMain.handle(IPC.messageRecall, (_event, conversationId: string, messageId: number) =>
    service.recallMessage(conversationId, messageId)
  )
  ipcMain.handle(IPC.messageDelete, (_event, conversationId: string, messageId: number) =>
    service.deleteMessage(conversationId, messageId)
  )
  ipcMain.handle(IPC.messageTyping, (_event, conversationId: string) =>
    service.notifyTyping(conversationId)
  )
  ipcMain.handle(IPC.conversationClear, (_event, conversationId: string) =>
    service.clearConversation(conversationId)
  )
  ipcMain.handle(IPC.uiConfirm, async (_event, title: string, message: string) => {
    const result = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['取消', '确定'],
      defaultId: 0,
      cancelId: 0,
      title,
      message
    })
    return result.response === 1
  })
  ipcMain.handle(IPC.conversationRead, (_event, conversationId: string, messageId: number) =>
    service.markRead(conversationId, messageId)
  )
  ipcMain.handle(IPC.conversationReadAll, () => service.markAllRead())
  ipcMain.handle(IPC.conversationDraft, (_event, conversationId: string, draft: string) =>
    service.saveDraft(conversationId, draft)
  )
  ipcMain.handle(IPC.conversationPin, (_event, conversationId: string, pinned: boolean) =>
    service.setPinned(conversationId, pinned)
  )
  ipcMain.handle(IPC.peerAlias, (_event, peerKey: string, alias: string) =>
    service.setAlias(peerKey, alias)
  )
  ipcMain.handle(IPC.peersRefresh, () => service.refreshPeers())
  ipcMain.handle(IPC.peerMerge, (_event, targetKey: string, originKeys: string[]) =>
    service.mergePeers(targetKey, originKeys)
  )
  ipcMain.handle(IPC.identityPickAvatar, () => service.pickAvatar())
  ipcMain.handle(IPC.identityClearAvatar, () => service.clearAvatar())
  ipcMain.handle(IPC.identityStatus, (_event, status: number) => service.setStatus(status))
  ipcMain.handle(IPC.storageImportNwtPreview, () => service.previewNwtImport())
  ipcMain.handle(IPC.storageImportNwtApply, (_event, request) => service.applyNwtImport(request))
  ipcMain.handle(IPC.groupCreate, (_event, name: string, memberUserIds: string[]) =>
    service.createGroup(name, memberUserIds)
  )
  ipcMain.handle(IPC.groupAvatar, (_event, groupId: string, path?: string) =>
    service.pickGroupAvatar(groupId, path)
  )
  ipcMain.handle(IPC.groupInvite, (_event, groupId: string, memberUserIds: string[]) =>
    service.inviteToGroup(groupId, memberUserIds)
  )
  ipcMain.handle(IPC.groupKick, (_event, groupId: string, userId: string) =>
    service.kickFromGroup(groupId, userId)
  )
  ipcMain.handle(IPC.groupLeave, (_event, groupId: string) => service.leaveGroup(groupId))
  ipcMain.handle(IPC.groupDismiss, (_event, groupId: string) => service.dismissGroup(groupId))
  ipcMain.handle(IPC.groupDelete, (_event, groupId: string) => service.deleteGroup(groupId))
  ipcMain.handle(IPC.peerDelete, (_event, peerKey: string) => service.deleteContact(peerKey))
  ipcMain.handle(IPC.emotionList, () => service.listFavorites())
  ipcMain.handle(IPC.emotionAdd, (_event, fileId: string) => service.addFavorite(fileId))
  ipcMain.handle(IPC.emotionRemove, (_event, id: string) => service.removeFavorite(id))
  ipcMain.handle(IPC.emotionStage, (_event, conversationId: string, id: string) =>
    service.stageFavorite(conversationId, id)
  )
  ipcMain.handle(IPC.filesList, (_event, conversationId?: string) =>
    service.listFiles(conversationId)
  )
  ipcMain.handle(IPC.fileAccept, (_event, id: string) => service.acceptFile(id))
  ipcMain.handle(IPC.fileReject, (_event, id: string) => service.rejectFile(id))
  ipcMain.handle(IPC.fileCancel, (_event, id: string) => service.cancelFile(id))
  ipcMain.handle(IPC.fileAcceptFolder, (_event, taskId: string) => service.acceptFolder(taskId))
  ipcMain.handle(IPC.fileRejectFolder, (_event, taskId: string) => service.rejectFolder(taskId))
  ipcMain.handle(IPC.fileCancelFolder, (_event, taskId: string) => service.cancelFolder(taskId))
  ipcMain.handle(IPC.fileOpen, (_event, id: string) => service.openFile(id))
  ipcMain.handle(IPC.fileOpenPath, (_event, path: string) => service.openPath(path))
  ipcMain.handle(IPC.fileExists, (_event, path: string) => service.pathExists(path))
  ipcMain.handle(IPC.fileCopyImage, (_event, id: string) => service.copyImage(id))
  ipcMain.handle(IPC.fileReveal, (_event, id: string) => service.revealFile(id))
  ipcMain.handle(IPC.fileRevealPath, (_event, path: string) => service.revealPath(path))
  ipcMain.handle(IPC.fileSaveAs, (_event, id: string) => service.saveFileAs(id))
  ipcMain.handle(IPC.filePick, (_event, conversationId: string) =>
    service.pickStaged(conversationId)
  )
  ipcMain.handle(IPC.filePickImages, (_event, conversationId: string) =>
    service.pickImages(conversationId)
  )
  ipcMain.handle(IPC.filePaste, (_event, conversationId: string) =>
    service.pasteStaged(conversationId)
  )
  ipcMain.handle(
    IPC.fileStagePaths,
    (_event, conversationId: string, paths: string[], sticker: boolean) =>
      service.stagePaths(conversationId, paths, sticker)
  )
  ipcMain.handle(
    IPC.fileStageBytes,
    (_event, conversationId: string, name: string, data: ArrayBuffer, sticker: boolean) =>
      service.stageBytes(conversationId, name, data, sticker)
  )
  ipcMain.handle(IPC.fileStagedRemove, (_event, conversationId: string, id: string) =>
    service.removeStaged(conversationId, id)
  )
  ipcMain.handle(IPC.fileStagedSend, (_event, conversationId: string, text?: string) =>
    service.sendStaged(conversationId, text)
  )
  ipcMain.handle(IPC.fileSendRich, (_event, conversationId: string, parts) =>
    service.sendRich(conversationId, parts)
  )
  ipcMain.handle(IPC.fileSendFolder, (_event, conversationId: string, path: string) =>
    service.sendFolder(conversationId, path)
  )
  ipcMain.handle(IPC.fileBatchSend, (_event, batchId: string, peerKeys: string[], parts) =>
    service.batchSend({ batchId, peerKeys, parts })
  )
  // 点击通知或未读条目：清弹窗、恢复主窗口、跳到对应会话
  ipcMain.on(IPC.uiJumpToConversation, (_event, conversationId: string) => {
    service.clearToasts()
    hideTrayPopup()
    showMainWindow()
    getMainWindow()?.webContents.send(IPC.uiSelectConversation, conversationId)
  })
  // 悬停列表：光标离开的复查与内容行数变化时重新贴齐托盘上方
  ipcMain.on(IPC.uiPopupLeave, () => onPopupLeave())
  ipcMain.on(IPC.uiPopupRows, (_event, rows: number) => resizeTrayPopup(rows))
}
