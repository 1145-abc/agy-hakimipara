/**
 * 0-Token 农场客观测报与待办提示生成器 (src/commands/persona.mjs)
 *
 * 注意：不设固定猫猫名字与硬编码人设台词，由控制台当前角色卡在对话中按实况自由发挥。
 */
import { getFarmTodoSummary } from '../engine/simulation.mjs';

export function buildCatCaption(state, actionMessage, config = {}, nowMs = Date.now()) {
  const todo = getFarmTodoSummary(state, config.daylightMode || 'realtime', nowMs);

  const todoHints = [];
  if (todo.readyTiles.length > 0) {
    todoHints.push(`可采收：${todo.readyTiles.slice(0, 3).join('、')} → /农场 收`);
  }
  if (todo.dryTiles.length > 0) {
    todoHints.push(`偏干(${todo.dryTiles.length}格) → /农场 水`);
  }
  if (todo.wiltedTiles.length > 0) {
    todoHints.push(`打蔫休眠(${todo.wiltedTiles.length}格) → 浇水即可恢复`);
  }
  if (todo.totalLeaves >= 3 && state.facilities?.compost_bin?.built && state.facilities?.compost_bin?.enabled) {
    todoHints.push(`落叶${todo.totalLeaves}份可堆肥 → /农场 堆肥`);
  }

  const lines = [];
  if (actionMessage) lines.push(`🌿 ${actionMessage}`);
  if (todoHints.length > 0) lines.push(`📌 ${todoHints.join(' | ')}`);
  return lines.join('\n');
}

export function buildHelpText() {
  return [
    '🐾 猫猫农场（仅限 QQ 主人私聊 · 默认 0-Token 省额度）',
    '• /农场 或 /农场 拍照：本地结算并直发最新高清农场实拍 PNG',
    '• /农场 改名 <新名称>：修改自定义农场招牌名称',
    '• /农场 开垦 <坐标>：正交相邻逐格开垦新地（2×2 → 最多 4×5 共 20 格，支持 1行3列 或 3,1）',
    '• /农场 升级：菜园评级与猫币达标后晋升等级，解锁更多格数与设施',
    '• /农场 种 <作物> [x,y] | /农场 水 [x,y|全部] | /农场 收',
    '• /农场 详情 <x,y>：查看品质星级(★~★★★★★)、黄金带与成长进度',
    '• /农场 排水 <x,y> | /农场 移栽 <x1,y1> <x2,y2> | /农场 铲除 <x,y>',
    '• /农场 商店 | /农场 买 <物品> [数量] | /农场 买种 <作物> [数量] | /农场 卖 [果篮|株 x,y]',
    '• /农场 买盆 <花盆> | /农场 放盆 <花盆> <x,y> | /农场 收盆 <x,y>',
    '• /农场 设施 [建/移/开/关 名称 x,y] | /农场 堆肥 | /农场 施肥 <x,y>',
    '• /农场 灌溉 <x,y|全部> <湿度|关> | /农场 标本 [列表|收藏|放回]',
    '• /农场 日志 [未读|主人|猫猫|菜园] | /农场 日志 已读 <编号|全部> | /农场 留言 <内容>',
    '• /农场 提醒 <关|开> | /农场 喂薄荷',
  ].join('\n');
}
