/**
 * 控制台与桥接 HTTP 子路由统一聚合出口 (src/routes/index.js)
 */
import { createMemoryV2Routes } from './memory-v2.js';
import { createSharedMemoryAndGenericRoutes } from './shared-memory.js';
import { createBilibiliRoutes } from './bilibili.js';
import { createDouyinRoutes } from './douyin.js';
import { createUsageAndSystemRoutes } from './usage-and-system.js';
import { createExtensionsAndStickersRoutes } from './extensions-and-stickers.js';
import { createSessionsAndLiveRoutes } from './sessions-and-live.js';
import { createConsoleAdminRoutes } from './console-admin.js';
import { createSoulMarketRoutes } from './soul-market-routes.js';
import { createSocialV2CoreRoutes } from './social-v2-core.js';
import { createSocialV2MediaRoutes } from './social-v2-media.js';
import { createTrpgRoutes } from './trpg.js';
import { createTabletopRoutes } from './tabletop.js';
import { createFactCheckRoutes } from './fact-check.js';
import { createReminderRoutes } from './reminders.js';
import { createMusicRoutes } from './music.js';
import { createNcmTogetherRoutes } from './ncm-together.js';
import { createRemoteTaskRoutes } from './remote-task.js';
import { createJoinRequestRoutes } from './join-requests.js';
import { createQzoneRoutes } from './qzone.js';
import { createDesktopPetRoutes } from './desktop-pet.js';
import { createWhaleWeChatRoutes } from './whale-wechat-routes.js';

/**
 * 按模块顺序组合 HTTP 子路由分发器；命中任一子路由则返回 `true`，未命中返回 `false` 交由主处理器处理。
 * @param {object} ctx
 */
export function createBridgeRouter(ctx) {
  const handlers = [
    createMemoryV2Routes(ctx),
    createUsageAndSystemRoutes(ctx),
    createSharedMemoryAndGenericRoutes(ctx),
    createBilibiliRoutes(ctx),
    createDouyinRoutes(ctx),
    createMusicRoutes(ctx),
    createNcmTogetherRoutes(ctx),
    createExtensionsAndStickersRoutes(ctx),
    createRemoteTaskRoutes(ctx),
    createJoinRequestRoutes(ctx),
    createQzoneRoutes(ctx),
    createDesktopPetRoutes(ctx),
    createWhaleWeChatRoutes(ctx),
    ...(ctx?.enableFullBridgeRoutes === true
      ? [
          createSoulMarketRoutes(ctx),
          createConsoleAdminRoutes(ctx),
          createSessionsAndLiveRoutes(ctx),
          createSocialV2CoreRoutes(ctx),
          createSocialV2MediaRoutes(ctx),
          createTrpgRoutes(ctx),
          createTabletopRoutes(ctx),
          createFactCheckRoutes(ctx),
          createReminderRoutes(ctx),
        ]
      : []),
  ];

  return async function dispatchBridgeRoute(req, res, url, helpers) {
    for (const handle of handlers) {
      if (await handle(req, res, url, helpers)) return true;
    }
    return false;
  };
}
