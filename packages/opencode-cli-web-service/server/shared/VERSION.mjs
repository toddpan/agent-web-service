// VERSION.mjs — web-service-shared 共享模块的来源与版本（vendoring 到各插件 server/shared/ 后字节一致）
export const WEB_SERVICE_SHARED_VERSION = {
  name: 'web-service-shared',
  version: '0.1.0',
  // 来源：dsh-web-service@0.10.4 —— src/session-system-prompt.ts（存储/输入）、
  // src/sessions.ts（systemPrompt 分支）、src/model-config*.ts（管理员面形状）
  source: 'dsh-web-service@0.10.4',
}
