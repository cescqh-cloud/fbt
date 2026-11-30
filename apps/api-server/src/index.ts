import { RealFenbeitongAdapter } from '@ai-reimbursement/fenbeitong-sdk';
import { createApp, createIsolatedPublicFileServer } from './app.js';

async function start() {
  const { app, config, service, dingtalkClient, dingtalkBot } = await createApp();

  if (config.host !== '127.0.0.1' && config.host !== 'localhost') {
    app.log.warn(
      { host: config.host },
      '安全提示：M1 本地版默认应仅监听 127.0.0.1，请勿直接暴露为生产服务'
    );
  }

  await app.listen({ host: config.host, port: config.port });
  console.log(
    `[api-server] 集团 AI 智能报销助手后端已启动: http://${config.host}:${config.port} (环境: ${config.appEnv.toUpperCase()})`
  );

  // 真实环境下启动后后台静默预热分贝通只读主数据缓存（部门树与自定义档案），消除首位员工打开模板的冷启动等待
  const adapter = service.getAdapter();
  if (adapter instanceof RealFenbeitongAdapter) {
    setTimeout(() => {
      void adapter.warmupReadOnlyCaches().catch(() => {});
    }, 1500).unref();
  }

  if (config.dingtalkStreamEnabled && dingtalkClient.isConfigured) {
    dingtalkBot.start();
    console.log('[api-server] 钉钉企业内部机器人 Stream 模式已启动');
  }

  if (config.publicFileListenPort > 0) {
    const fileServer = createIsolatedPublicFileServer(service);
    await fileServer.listen({ host: '0.0.0.0', port: config.publicFileListenPort });
    console.log(
      `[api-server] 独立隔离临时文件服务已启动: http://0.0.0.0:${config.publicFileListenPort} (仅开放一次性签名原件下载，不暴露主API)`
    );
  }
}

start().catch((err) => {
  console.error('[api-server] 启动失败:', err);
  process.exit(1);
});
