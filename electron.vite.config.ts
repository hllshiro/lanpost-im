import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    build: {
      // 表情资源一律输出成独立文件：发送链路只认 file:/http: 地址，
      // 小于 4 KB 的图不能内联成 data: URL，否则小表情无法发送
      assetsInlineLimit: (filePath: string): boolean | undefined =>
        /[\\/]assets[\\/]emotion[\\/]/.test(filePath) ? false : undefined
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [vue()]
  }
})
