export interface ImageReversePush {
  ip: string
  taskId: string
}

// 群图片的反向请求可能携带对端自己的任务号，也可能直接携带本端文件号
export function matchImageReverse(
  pushesByFile: ReadonlyMap<number, readonly ImageReversePush[]>,
  ip: string,
  taskId: string,
  started: ReadonlySet<string>
): number | null {
  for (const [fileId, pushes] of pushesByFile) {
    if (pushes.some((push) => push.taskId === taskId)) return fileId
  }
  for (const fileId of pushesByFile.keys()) {
    if (taskId === String(fileId) || taskId === `pf${fileId}`) return fileId
  }
  for (const [fileId, pushes] of pushesByFile) {
    if (pushes.some((push) => push.ip === ip) && !started.has(`${fileId}:${ip}`)) return fileId
  }
  return null
}
