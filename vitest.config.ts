import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'], // 只跑 test 目录下的 ts 文件
  },
});
