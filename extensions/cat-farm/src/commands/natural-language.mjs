/**
 * QQ 主人私聊自然语言指令解析器 (src/commands/natural-language.mjs)
 *
 * 允许主人不用输入 `/` 斜杠命令，直接用自然语言指挥猫猫拍照、巡园、浇水、收菜等（0 Token）。
 * 闲聊式提问（如「你觉得农场怎么样」）返回 null，交还给大模型角色卡自然回应。
 */

function extractCoordToken(text) {
  const cn = /(\d+\s*行\s*\d+\s*列)/.exec(text);
  if (cn) return cn[1].replace(/\s+/g, '');
  const xy = /\b([1-5]\s*[,，]\s*[1-4])\b/.exec(text);
  if (xy) return xy[1].replace(/[，\s]+/g, ',');
  return '';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseNaturalFarmCommand(rawText = '', farmName = '') {
  const text = String(rawText || '').trim();
  if (!text || text.startsWith('/') || text.length > 80) return null;

  const cleanFarmName = String(farmName || '').trim();
  const hasAnchor = /(?:农场|菜园|花园|菜地|果篮|田地|作物|农田|小菜园)/.test(text)
    || (cleanFarmName.length >= 2 && new RegExp(escapeRegExp(cleanFarmName)).test(text));
  const hasCatnipFeed = /(?:喂|给.*喂|来一束|赏).*猫薄荷|喂薄荷/.test(text);

  if (!hasAnchor && !hasCatnipFeed) return null;

  // 喂薄荷
  if (hasCatnipFeed) {
    return { type: 'command', args: '喂薄荷' };
  }

  // 排除纯闲聊评价类问句（留给猫猫角色卡回答）
  if (/(?:觉得|喜欢|好看吗|怎么样|怎么看待|名字好听|聊聊|说说)/.test(text) && !/(?:拍|照|看一圈|巡|浇|水|收|肥|卖|日志|记录)/.test(text)) {
    return null;
  }

  // 1. 拍照 / 看照片
  if (/(?:拍.*(?:照|图)|发.*(?:照|图)|看看.*(?:照片|实拍)|来张.*(?:照|图))/.test(text)
    || /(?:农场|菜园|花园).*(?:照片|实拍|截图|海报)/.test(text)) {
    return { type: 'command', args: '拍照' };
  }

  // 2. 巡一圈 / 检查作物
  if (/(?:去?看一圈|巡一圈|巡一下|巡园|逛一圈|去看看.*(?:作物|菜)|检查一下.*(?:作物|农场|菜园|花园)|照看一下.*(?:农场|菜园|花园))/.test(text)) {
    const doCare = /(?:顺便|顺手|帮我)?(?:浇水|补水|收菜|收获|照料|打理|堆肥)/.test(text);
    return { type: 'patrol_inspect', doCare };
  }

  const coord = extractCoordToken(text);

  // 3. 浇水 / 补水
  if (/(?:浇点?水|浇一下水|浇下水|补点?水|补下水|给.*浇水)/.test(text)) {
    return { type: 'command', args: coord ? `水 ${coord}` : '水' };
  }

  // 4. 收获 / 收菜
  if (/(?:收菜|收一下菜|去收获|帮我收|把.*(?:菜|果子|成熟|熟了|作物).*收|收获)/.test(text)) {
    return { type: 'command', args: coord ? `收 ${coord}` : '收' };
  }

  // 5. 施肥（需指定坐标）
  if (/(?:施肥|施一下肥|施点肥)/.test(text) && coord) {
    return { type: 'command', args: `施肥 ${coord}` };
  }

  // 6. 卖果篮
  if (/(?:卖掉?果篮|把果篮卖|果篮全部?卖|清空果篮卖)/.test(text)) {
    return { type: 'command', args: '卖 果篮' };
  }

  // 7. 查共同日志
  if (/(?:看|查|翻|读).*(?:日志|记录|日记)/.test(text)) {
    return { type: 'command', args: '日志' };
  }

  return null;
}
