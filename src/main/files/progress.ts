// 同一个文件任务会同时收到本端数据进度和对端 1012 接收进度。真实内网通
// 客户端上报的 RECVD_SIZE 会来回抖动（先报到前一块，再退回后一块），
// 本端发送进度也可能落下对端已经报过的值；界面只按最大值前进，避免进度条
// 来回跳。size 已知时再按大小封顶，防止异常上报把百分比推过 100。
export function monotonicProgress(previous: number, received: number, size: number): number {
  if (!Number.isFinite(received) || received < 0) return previous
  const ceiling = size > 0 ? size : received
  return Math.min(ceiling, Math.max(previous, received))
}
