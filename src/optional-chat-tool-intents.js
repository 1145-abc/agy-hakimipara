// Only current user content should opt into optional tool instructions.
const MUSIC_LINK = /(?:music\.163\.com|y\.qq\.com|163cn\.tv)|\[音乐分享\s*[|｜\]]|\b(?:163:\d+|qq:songmid)/i;
const MUSIC_REQUEST = /^(?:点歌|推歌|搜歌|查歌|歌词|一起听)[!！。?？]?\s*$|(?:听听|播|播放|放|唱|来|发|分享|推荐|安利|搜|查|找)(?:.{0,12})(?:首歌|歌曲|歌词|音乐|歌单|曲子)|(?:播|放|来|发|推荐)(?:给我|一下|一)?首|(?:点歌|推歌|搜歌|查歌)\s*[:：]|(?:想|要|来|叫|邀|拉|进|加|建|开).{0,8}一起听|一起听.{0,8}(?:房间|链接|邀请)|(?:正在|现在)放的(?:歌|曲)/i;
const REMINDER_REQUEST = /(?:提醒|叫|喊|催)(?:一下|下)?(?:我|我们|主人)|(?:帮我|给我|麻烦|请你|能不能).{0,12}(?:提醒|设.{0,4}闹钟|定.{0,4}闹钟)|(?:设|定)(?:个|一个)?\d{1,2}(?:点(?:半)?|[:：]\d{2})(?:的)?闹钟|(?:设|定|加|建|开|关|看|查|删|取消|改|列出|管理)(?:一个|个|一下|掉|了|所有|我的|现有的)?(?:闹钟|定时提醒)|^(?:闹钟|定时提醒)(?:[？?])?$|(?:每天|工作日|明早|今晚).{0,15}(?:叫|喊|提醒|催)/i;
const OWNER_CONTROL = /(?:不想睡|睡不着|失眠|醒了|我起床了|先睡|去睡|我要睡|睡觉了|睡啦|晚安|good\s*night)|(?:稍后|待会|等我.{0,8}(?:完|结束)).{0,6}(?:陪你|来找你)|(?:换班|改.{0,8}作息|调整.{0,8}作息)|(?:搞定|完成|办完|弄好了).{0,6}(?:不用再|不用|别再).{0,4}(?:提醒|叫|催)/i;
const FOLLOW_UP = /^\s*(?:那|就|改成|换成|推迟到|提前到)?\s*(?:这首|那首|下一首|这个点|那个点|(?:明天|后天|明早|每天|工作日)?\s*\d{1,2}(?:点(?:半|\d{1,2}分?)?|[:：]\d{2}))[。！!?？～~\s]*$/;

export function sniffOptionalChatToolIntents(text = '', { recentText = '', wakeReason = '' } = {}) {
  const current = String(text || '').trim();
  const followUp = FOLLOW_UP.test(current) ? String(recentText || '') : '';
  const corpus = [current, followUp].filter(Boolean).join('\n');
  const reason = String(wakeReason || '').trim();
  const needsReminder = REMINDER_REQUEST.test(corpus);
  return {
    needsSongTools: MUSIC_LINK.test(corpus) || MUSIC_REQUEST.test(corpus),
    needsReminder,
    needsOwnerControl: needsReminder || OWNER_CONTROL.test(corpus) || /^owner(?:Morning|Event)Alarm\b/i.test(reason),
  };
}
